# scanner/ocr_service.py

from io import BytesIO
from decimal import Decimal, InvalidOperation
from statistics import median
import re

import cv2
import numpy as np
import pytesseract

from PIL import Image, ImageOps
from pytesseract import Output

from .receipt_parser import parse_receipt, header_layout, parse_row
from .receipt_validator import validate_receipt


import os
import platform
from time import perf_counter

if platform.system() == "Windows":
    pytesseract.pytesseract.tesseract_cmd = r"D:\Tools\tesseract.exe"
else:
    pytesseract.pytesseract.tesseract_cmd = os.getenv(
        "TESSERACT_CMD", "/usr/bin/tesseract"
    )

# The parser remains responsible for deciding
# whether an amount is valid.
NUMBER_RE = re.compile(r"\d")

SUMMARY_RE = re.compile(
    r"^(?:sub[\s-]*total|grand\s*total|"
    r"net\s*total|total|cgst|sgst|igst|"
    r"discount|less|service\s*charge)\b",
    re.IGNORECASE,
)

TABLE_HEADER_RE = re.compile(
    r"\b(?:item|description|particulars)\b"
    r".*\b(?:price|qty|quantity|amount|total)\b",
    re.IGNORECASE,
)


def prepare_image(image_file, max_dimension=4000):
    image = Image.open(BytesIO(image_file.read()))
    image = ImageOps.exif_transpose(image)
    image = image.convert("RGB")

    if image.width < 1200:
        scale = 1200 / image.width

        image = image.resize(
            (
                1200,
                max(1, round(image.height * scale))
            ),
            Image.Resampling.LANCZOS,
        )

    if max(image.size) > max_dimension:
        scale = max_dimension / max(image.size)

        image = image.resize(
            (
                max(1, round(image.width * scale)),
                max(1, round(image.height * scale)),
            ),
            Image.Resampling.LANCZOS,
        )

    return np.array(image)


def preprocess_receipt(rgb):
    """Conservative bright-paper crop and small-angle deskew."""
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    h, w = gray.shape
    _, mask = cv2.threshold(gray, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if contours:
        c = max(contours, key=cv2.contourArea)
        x, y, cw, ch = cv2.boundingRect(c)
        if cv2.contourArea(c) > .35*h*w and cw > .35*w and ch > .65*h:
            pad = max(12, int(.04*max(cw,ch)))
            rgb = rgb[max(0,y-pad):min(h,y+ch+pad), max(0,x-pad):min(w,x+cw+pad)]
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    edges = cv2.Canny(gray, 50, 150)
    segments = cv2.HoughLinesP(edges, 1, np.pi/180, 80, minLineLength=max(40, gray.shape[1]//5), maxLineGap=12)
    angles = []
    if segments is not None:
        for x1, y1, x2, y2 in segments.reshape(-1, 4):
            a = np.degrees(np.arctan2(y2-y1,x2-x1))
            a = (a+90)%180-90
            if abs(a) <= 8: angles.append(a)
    if len(angles) >= 5:
        angle = float(median(angles))
        if .5 < abs(angle) <= 8 and median(abs(a-angle) for a in angles) < 1.5:
            h,w = gray.shape
            pad = int(max(h,w)*.08)+4
            rgb = cv2.copyMakeBorder(rgb,pad,pad,pad,pad,cv2.BORDER_CONSTANT,value=(255,255,255))
            h,w = rgb.shape[:2]
            rgb = cv2.warpAffine(rgb,cv2.getRotationMatrix2D((w/2,h/2),angle,1),(w,h),borderValue=(255,255,255))
    return rgb


def repair_rows(result, budget=8):
    """Use neighboring valid rows to locate numeric columns; preserve names."""
    lines = result['lines']
    texts = [line['text'] for line in lines]
    layout = None
    samples = []
    pending = []
    for i, line in enumerate(lines):
        text = line['text']
        header = header_layout(text)
        if header:
            layout = header
            continue
        if layout and SUMMARY_RE.match(text):
            break
        if not layout or layout[1] != ['qty', 'rate', 'total']:
            continue
        old = parse_row(text, layout)
        if not old:
            continue
        words = line['words']
        if not old.get('needs_review') and len(words) >= 4:
            tail = words[-3:]
            if all(re.fullmatch(r'\d+(?:[.,]\d+)*', w['text']) for w in tail):
                samples.append(tail)
        elif old.get('needs_review'):
            pending.append((i, line, old, layout))
    attempts = 0
    changed = []
    image = result['image']
    if len(samples) >= 3:
        centers = [median((row[j]['left'] + row[j]['right']) / 2 for row in samples) for j in range(3)]
        edges = [int(median(row[0]['left'] for row in samples) - 8),
                 int((centers[0]+centers[1])/2), int((centers[1]+centers[2])/2),
                 int(max(row[2]['right'] for row in samples)+8)]
        if all(a < b for a,b in zip(edges, edges[1:])):
            for i, line, old, layout in pending:
                if attempts + 3 > budget:
                    break
                readings = []
                for left,right in zip(edges,edges[1:]):
                    crop = image[max(0,line['top']-4):min(image.shape[0],line['bottom']+4), max(0,left):min(image.shape[1],right)]
                    attempts += 1
                    readings.append(numeric_ocr(crop).strip())
                qty, rate, total = readings
                if not re.fullmatch(r'[1-9]\d{0,3}', qty):
                    continue
                r,t = to_decimal(rate.replace(',', '')), to_decimal(total.replace(',', ''))
                if r is None or t is None or r <= 0 or t <= 0 or abs(r*int(qty)-t)>Decimal('0.01'):
                    continue
                original_total = to_decimal(old.get('total_price'))
                if original_total is not None and original_total != t:
                    continue
                prefix = re.match(r'^\d+[.)]?\s+', texts[i]) if layout[0] else None
                if layout[0] and not prefix:
                    continue
                candidate = (prefix.group() if prefix else '') + old['name'] + f' {qty} {r:.2f} {t:.2f}'
                new = parse_row(candidate, layout)
                if new and not new.get('needs_review') and new['name'] == old['name']:
                    texts[i] = candidate
                    changed.append((i, old['name']))
    if changed:
        parsed = parse_receipt('\n'.join(texts))
        # Never certify a repaired row automatically, including duplicate names.
        names = {normalize_name(name) for _,name in changed}
        for item in parsed['items']:
            if normalize_name(item['name']) in names:
                item['needs_review'] = True
        if len(parsed['items']) == len(result['parsed']['items']):
            result['parsed'] = parsed
            result['repaired_text'] = '\n'.join(texts)
            result['recovered_rows'] = len(changed)
    return attempts


def create_variants(rgb_image):
    gray = cv2.cvtColor(rgb_image, cv2.COLOR_RGB2GRAY)
    enhanced = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(gray)
    blurred = cv2.GaussianBlur(enhanced, (3, 3), 0)
    adaptive = cv2.adaptiveThreshold(
        blurred, 255, cv2.ADAPTIVE_THRESH_GAUSSIAN_C,
        cv2.THRESH_BINARY, 31, 11,
    )
    yield "adaptive", adaptive
    yield "grayscale", gray
    yield "enhanced", enhanced
    _, otsu = cv2.threshold(enhanced, 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    yield "otsu", otsu


def extract_words(data):
    words = []

    for index, raw_text in enumerate(data["text"]):
        word = str(raw_text).strip()

        if not word:
            continue

        try:
            confidence = float(
                data["conf"][index]
            )
        except (ValueError, TypeError):
            confidence = -1

        left = int(data["left"][index])
        top = int(data["top"][index])
        width = int(data["width"][index])
        height = int(data["height"][index])

        if width <= 0 or height <= 0:
            continue

        words.append({
            "text": word,
            "left": left,
            "top": top,
            "right": left + width,
            "bottom": top + height,
            "center_y": top + height / 2,
            "height": height,
            "confidence": confidence,
        })

    return words


def reconstruct_lines(data):
    """
    Group OCR words by their vertical positions.

    This helps when Tesseract places the name,
    quantity and price in separate text blocks
    even though they belong to the same row.
    """

    words = extract_words(data)

    if not words:
        return []

    heights = [
        word["height"]
        for word in words
    ]

    typical_height = median(heights)

    # Keep the threshold proportional to the
    # actual text size rather than the receipt size.
    tolerance = max(
        4,
        min(18, typical_height * 0.45),
    )

    words.sort(
        key=lambda word: (
            word["center_y"],
            word["left"],
        )
    )

    groups = []

    for word in words:
        best_group = None
        best_distance = float("inf")

        for group in groups:
            distance = abs(
                word["center_y"] -
                group["center_y"]
            )

            if (
                distance <= tolerance
                and distance < best_distance
            ):
                best_group = group
                best_distance = distance

        if best_group is None:
            groups.append({
                "center_y": word["center_y"],
                "words": [word],
            })
        else:
            best_group["words"].append(word)

            centers = [
                entry["center_y"]
                for entry in best_group["words"]
            ]

            best_group["center_y"] = (
                sum(centers) / len(centers)
            )

    lines = []

    for group in groups:
        row_words = sorted(
            group["words"],
            key=lambda word: word["left"],
        )

        text = " ".join(
            word["text"]
            for word in row_words
        )

        valid_confidences = [
            word["confidence"]
            for word in row_words
            if word["confidence"] >= 0
        ]

        confidence = (
            sum(valid_confidences)
            / len(valid_confidences)
            if valid_confidences
            else 0.0
        )

        lines.append({
            "text": text,
            "top": min(
                word["top"]
                for word in row_words
            ),
            "bottom": max(
                word["bottom"]
                for word in row_words
            ),
            "left": min(
                word["left"]
                for word in row_words
            ),
            "right": max(
                word["right"]
                for word in row_words
            ),
            "confidence": round(
                confidence, 2
            ),
            "words": row_words,
        })

    lines.sort(
        key=lambda line: (
            line["top"],
            line["left"],
        )
    )

    return lines


def get_confidence(data):
    values = []

    for raw in data["conf"]:
        try:
            value = float(raw)
        except (TypeError, ValueError):
            continue

        if value >= 0:
            values.append(value)

    if not values:
        return 0.0

    return round(
        sum(values) / len(values),
        2,
    )


def numeric_ocr(crop, psm=7):
    if crop.size == 0:
        return ""

    if len(crop.shape) == 3:
        crop = cv2.cvtColor(
            crop,
            cv2.COLOR_RGB2GRAY,
        )

    crop = cv2.copyMakeBorder(
        crop,
        10,
        10,
        10,
        10,
        cv2.BORDER_CONSTANT,
        value=255,
    )

    crop = cv2.resize(
        crop,
        None,
        fx=3,
        fy=3,
        interpolation=cv2.INTER_CUBIC,
    )

    return pytesseract.image_to_string(
        crop,
        config=(
            f"--psm {psm} "
            "-c tessedit_char_whitelist=0123456789.,"
        ),
    ).strip()


def get_price_candidates(image, line, force=False):
    """
    Scan the rightmost amount-like word separately.

    Return alternatives for review, not automatic
    replacements.
    """

    words = line["words"]

    numeric_words = [
        word
        for word in words
        if NUMBER_RE.search(word["text"])
    ]

    if not numeric_words:
        return []

    # The rightmost numeric token is often the
    # line total, but not always.
    target = max(
        numeric_words,
        key=lambda word: word["right"],
    )

    image_height, image_width = image.shape[:2]

    x1 = max(
        0,
        target["left"] - 5,
    )
    x2 = min(
        image_width,
        target["right"] + 5,
    )
    y1 = max(
        0,
        target["top"] - 5,
    )
    y2 = min(
        image_height,
        target["bottom"] + 5,
    )

    crop = image[y1:y2, x1:x2]

    if crop.size == 0:
        return []

    candidates = [
        target["text"],
    ]

    if not force and target["confidence"] >= 90 and re.fullmatch(r"\d+(?:[.,]\d+)*", target["text"]):
        return candidates

    for psm in (7, 8):
        reading = numeric_ocr(
            crop,
            psm=psm,
        )

        if reading:
            candidates.append(reading)

    return list(
        dict.fromkeys(candidates)
    )


def to_decimal(value):
    if value is None:
        return None

    try:
        result = Decimal(str(value))

        if not result.is_finite():
            return None

        return result
    except (InvalidOperation, TypeError, ValueError):
        return None


def score_result(parsed, validation, confidence):
    """
    Score a complete OCR pass.

    A consistent subtotal is useful evidence,
    but it does not guarantee every item is correct.
    """

    items = parsed["items"]

    score = min(len(items), 40) * 12

    score += confidence * 0.15

    missing = len(
        validation.get(
            "missing_price_indices", []
        )
    )

    score -= missing * 12

    if validation["subtotal_matches"] is True:
        score += 100

    elif validation["subtotal_matches"] is False:
        score -= 70

    if parsed["summary"].get("subtotal"):
        score += 15

    if parsed["summary"].get("total"):
        score += 10

    for item in items:
        price = to_decimal(
            item.get("total_price")
        )

        if price is None:
            continue

        if price <= 0:
            score -= 20

        if item.get("needs_review"):
            score -= 3

    return score


def normalize_name(name):
    return re.sub(
        r"\s+",
        " ",
        str(name).lower().strip(),
    )


def find_item_line(item, lines):
    """
    Match an extracted item to an OCR row.

    This is a best-effort match. Duplicate food
    names may appear more than once on a receipt.
    """

    name = normalize_name(
        item.get("name", "")
    )

    if not name:
        return None

    for line in lines:
        line_text = normalize_name(
            line["text"]
        )

        if name in line_text:
            return line

    # Wrapped names may span multiple rows.
    name_words = name.split()

    if not name_words:
        return None

    for line in lines:
        line_text = normalize_name(
            line["text"]
        )

        if name_words[0] in line_text:
            return line

    return None


def collect_price_candidates(
    image,
    lines,
    items,
    force=False,
):
    """
    Attach numeric OCR alternatives to items.

    These are diagnostics, not verified prices.
    """

    candidates = []

    used_lines = set()

    for index, item in enumerate(items):
        matched = None
        matched_index = None

        name = normalize_name(
            item.get("name", "")
        )

        for line_index, line in enumerate(lines):
            if line_index in used_lines:
                continue

            text = normalize_name(
                line["text"]
            )

            if name and name in text:
                matched = line
                matched_index = line_index
                break

        if matched is None:
            matched = find_item_line(
                item,
                [
                    line
                    for line_index, line
                    in enumerate(lines)
                    if line_index not in used_lines
                ],
            )

            if matched is not None:
                matched_index = next(
                    (
                        i
                        for i, line
                        in enumerate(lines)
                        if line is matched
                    ),
                    None,
                )

        if matched is None:
            continue

        if matched_index is not None:
            used_lines.add(matched_index)

        if os.getenv("OCR_FAST_MODE", "1") == "1" and not item.get("needs_review") and to_decimal(item.get("total_price")) is not None:
            alternatives = [str(item.get("raw_price") or item["total_price"])]
        else:
            alternatives = get_price_candidates(
            image,
            matched,
            force=force or bool(item.get("needs_review")) or to_decimal(item.get("total_price")) is None,
        )

        candidates.append({
            "item_index": index,
            "item_name": item["name"],
            "line": matched["text"],
            "alternatives": alternatives,
        })

    return candidates


ADJUSTMENTS = ("cgst", "sgst", "igst", "gst", "service_charge", "discount")


def relevant_confidence(parsed, lines):
    # Require a distinct matching row for each item; ignore header/footer.
    remaining = list(lines)
    row_scores, numeric_scores = [], []
    for item in parsed["items"]:
        name = normalize_name(item.get("name", ""))
        matches = [line for line in remaining if name and name in normalize_name(line["text"])]
        if not matches:
            return 0.0, 0.0
        line = matches[0]
        remaining.remove(line)
        words = [w for w in line["words"] if w["confidence"] >= 0 and re.search(r"[A-Za-z0-9]", w["text"])]
        numbers = [w["confidence"] for w in words if NUMBER_RE.search(w["text"])]
        if not words or not numbers:
            return 0.0, 0.0
        row_scores.append(sum(w["confidence"] for w in words) / len(words))
        numeric_scores.extend(numbers)
    return round(min(row_scores, default=0), 2), round(min(numeric_scores, default=0), 2)


def strong_result_reasons(result):
    parsed = result["parsed"]
    validation = result["validation"]
    summary = parsed["summary"]
    reasons = []
    if not parsed["items"]:
        reasons.append("no items")
    if validation.get("ready_to_split") is not True:
        reasons.append("validator requires review")
    if validation.get("subtotal_matches") is not True:
        reasons.append("amount mismatch or unavailable")
    expected = to_decimal(validation.get("expected_amount"))
    if expected is None or expected <= 0:
        reasons.append("no positive expected amount")
    if result["item_confidence"] < 85:
        reasons.append("item row confidence below 85")
    if result["numeric_confidence"] < 80:
        reasons.append("numeric confidence below 80")
    for item in parsed["items"]:
        price = to_decimal(item.get("total_price"))
        if price is None or price <= 0 or item.get("needs_review"):
            reasons.append("uncertain item")
            break
    subtotal = to_decimal(summary.get("subtotal"))
    total = to_decimal(summary.get("total"))
    if subtotal is not None and total is not None:
        calculated = subtotal
        for key in ADJUSTMENTS:
            if key in summary:
                value = to_decimal(summary[key])
                if value is None or value < 0:
                    reasons.append("invalid adjustment")
                    break
                calculated += -value if key == "discount" else value
        if abs(calculated - total) > Decimal("0.01"):
            reasons.append("grand total inconsistent")
    return reasons


def is_strong_result(result):
    return not strong_result_reasons(result)


def receipt_signature(parsed):
    items = tuple((normalize_name(item.get("name", "")),
                   item.get("quantity"), to_decimal(item.get("total_price")),
                   to_decimal(item.get("unit_price")))
                  for item in parsed["items"])
    summary = tuple((key, to_decimal(parsed["summary"].get(key)))
                    for key in ("subtotal", "total", *ADJUSTMENTS))
    return items, summary


def arithmetic_verified(result):
    """Conservative single-pass path: independent printed checks."""
    parsed = result["parsed"]
    summary = parsed["summary"]
    if result["validation"].get("ready_to_split") is not True:
        return False
    if not parsed["items"] or result["item_confidence"] < 65:
        return False
    subtotal = to_decimal(summary.get("subtotal"))
    total = to_decimal(summary.get("total"))
    if subtotal is None or total is None or subtotal <= 0 or total <= 0:
        return False
    calculated = Decimal("0")
    for item in parsed["items"]:
        unit = to_decimal(item.get("unit_price"))
        price = to_decimal(item.get("total_price"))
        qty = item.get("quantity")
        if (item.get("needs_review") or unit is None or price is None
                or unit <= 0 or price <= 0 or not isinstance(qty, int) or qty <= 0):
            return False
        if abs(unit * qty - price) > Decimal("0.01"):
            return False
        calculated += price
    if abs(calculated - subtotal) > Decimal("0.01"):
        return False
    for key in ADJUSTMENTS:
        if key in summary:
            value = to_decimal(summary[key])
            if value is None or value < 0:
                return False
            calculated += -value if key == "discount" else value
    return abs(calculated - total) <= Decimal("0.01")


def stable_review_pair(first, second):
    """Stop only on matching, complete numbered tables; never approve a mismatch."""
    if first['variant'] == second['variant']:
        return False
    a, b = first['parsed'], second['parsed']
    if a != b or len(a['items']) < 3:
        return False
    if min(first['item_confidence'], second['item_confidence']) < 65:
        return False
    for result in (first, second):
        v = result['validation']
        if v.get('subtotal_matches') is not False or v.get('grand_total_matches') is not True:
            return False
        if v.get('missing_price_indices') or v.get('issues'):
            return False
        serials = []
        layout = None
        for line in result['lines']:
            text = line['text']
            header = header_layout(text)
            if header:
                layout = header
                continue
            if layout and SUMMARY_RE.match(text):
                break
            if layout and layout[0]:
                match = re.match(r'^([0-9]+)[.)]?\s+', text)
                if match:
                    serials.append(int(match.group(1)))
        if serials != list(range(1, len(a['items']) + 1)):
            return False
    return True


def run_passes(rgb_image, results, fast_mode, max_passes=8):
    initial_count = len(results)
    for variant_name, image in sorted(create_variants(rgb_image), key=lambda v: v[0] != "grayscale") if fast_mode else create_variants(rgb_image):
        for psm in (4, 6):
            pass_started = perf_counter()
            data = pytesseract.image_to_data(
                image, config=f"--psm {psm}", output_type=Output.DICT,
            )
            lines = reconstruct_lines(data)
            raw_text = "\n".join(line["text"] for line in lines)
            parsed = parse_receipt(raw_text)
            validation = validate_receipt(parsed["items"], parsed["summary"])
            confidence = get_confidence(data)
            item_confidence, numeric_confidence = relevant_confidence(parsed, lines)
            score = score_result(parsed, validation, confidence)
            result = {
                "variant": variant_name, "psm": psm,
                "raw_text": raw_text, "lines": lines, "image": image,
                "parsed": parsed, "validation": validation,
                "confidence": confidence, "score": score,
                "item_confidence": item_confidence, "numeric_confidence": numeric_confidence,
            }
            results.append(result)
            print(f"SplitMate OCR {variant_name}/{psm}: "
                  f"{perf_counter() - pass_started:.2f}s | overall={confidence} | items={item_confidence} | numeric_min={numeric_confidence} | validation={validation.get('ready_to_split')}", flush=True)
        # Require two strong readings agreeing on all parsed fields.
        if len(results) - initial_count < 2:
            continue
        first, second = results[-2:]
        if (fast_mode and is_strong_result(first) and is_strong_result(second)
                and receipt_signature(first["parsed"]) == receipt_signature(second["parsed"])):
            print("SplitMate OCR early exit: matching validated readings", flush=True)
            return True

        if fast_mode:
            batch = results[initial_count:]
            for i, left in enumerate(batch):
                for right in batch[i+1:]:
                    if stable_review_pair(left, right):
                        left['stable_review_exit'] = right['stable_review_exit'] = True
                        results[:] = [r for r in results if r is not left and r is not right] + [left, right]
                        print("SplitMate OCR early exit: stable numbered table; review required", flush=True)
                        return True

        print(f"SplitMate OCR continue: {strong_result_reasons(first)} / {strong_result_reasons(second)}; agreement={receipt_signature(first['parsed']) == receipt_signature(second['parsed'])}", flush=True)
        if len(results) - initial_count >= max_passes:
            break
    return False


def read_receipt(image_file):
    started = perf_counter()
    fast_mode = os.getenv("OCR_FAST_MODE", "1") == "1"
    try:
        max_dimension = max(1200, min(4000, int(os.getenv("OCR_MAX_DIMENSION", "4000"))))
    except ValueError:
        max_dimension = 4000
    # Preserve original resolution for exhaustive mode and fallback.
    original = prepare_image(image_file, 4000)
    rgb_image = preprocess_receipt(original) if fast_mode else original
    if fast_mode and max(original.shape[:2]) > max_dimension:
        scale = min(1, max_dimension / max(rgb_image.shape[:2]))
        rgb_image = cv2.resize(rgb_image, (max(1, round(rgb_image.shape[1] * scale)),
                                         max(1, round(rgb_image.shape[0] * scale))),
                               interpolation=cv2.INTER_AREA)
    # A copy with identical pixels is not a distinct OCR input.
    same_pixels = rgb_image.shape == original.shape and np.array_equal(rgb_image, original)
    if same_pixels:
        rgb_image = original
    results = []

    accepted = run_passes(rgb_image, results, fast_mode,
                          max_passes=2 if rgb_image is not original else 8)
    if fast_mode and not accepted and rgb_image is not original:
        print("SplitMate OCR: full-resolution fallback", flush=True)
        fallback = []
        fallback_accepted = run_passes(original, fallback, True)
        results.extend(fallback)
        accepted = fallback_accepted
        selection = fallback[-2:] if fallback_accepted else results
    else:
        selection = [results[-1]] if accepted and arithmetic_verified(results[-1]) else (results[-2:] if accepted else results)

    best = max(
        selection,
        key=lambda result: result["score"],
    )

    row_attempts = repair_rows(best) if fast_mode else 0
    items = [
        dict(item)
        for item in best["parsed"]["items"]
    ]

    if fast_mode and accepted and arithmetic_verified(best):
        # All line totals independently reconcile; retain original readings.
        price_candidates = [
            {"item_index": i, "item_name": item["name"],
             "line": (find_item_line(item, best["lines"]) or {}).get("text", ""),
             "alternatives": [str(item.get("raw_price") or item["total_price"])]}
            for i, item in enumerate(items)
        ]
    else:
        price_candidates = collect_price_candidates(
            best["image"],
            best["lines"],
            items,
            force=False,
        )

    # Compare numeric alternatives with the
    # selected OCR value. A disagreement indicates
    # uncertainty; do not overwrite the amount.
    for candidate in price_candidates:
        index = candidate["item_index"]

        if index >= len(items):
            continue

        current_price = to_decimal(
            items[index].get("total_price")
        )

        if current_price is None:
            items[index]["needs_review"] = True
            continue

        # Keep alternatives available to the
        # frontend without treating them as facts.
        items[index]["ocr_alternatives"] = (
            candidate["alternatives"]
        )

    # Revalidate after preparing the final items.
    validation = validate_receipt(
        items,
        best["parsed"]["summary"],
    )

    print(f"SplitMate OCR total: {perf_counter() - started:.2f}s | "
          f"Passes: {len(results)} | Items: {len(items)}", flush=True)

    return {
        "raw_text": best["raw_text"],
        "items": items,
        "summary": best["parsed"]["summary"],
        "validation": validation,
        "price_candidates": price_candidates,
        "ocr_details": {
            "variant": best["variant"],
            "psm": best["psm"],
            "confidence": best["confidence"],
            "item_confidence": best["item_confidence"],
            "numeric_confidence": best["numeric_confidence"],
            "passes_tested": len(results),
            "duplicate_preprocessing_skipped": bool(fast_mode and same_pixels),
            "optimization_version": "phase6.1-adaptive",
            "stable_review_exit": bool(best.get("stable_review_exit")),
            "row_rescans": row_attempts,
            "recovered_rows": best.get("recovered_rows", 0),
            "elapsed_seconds": round(perf_counter() - started, 2),
            "repaired_text": best.get("repaired_text"),
            "reconstruction": "position_based",
            "item_count": len(items),
        },
    }
