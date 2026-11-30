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

from .receipt_parser import parse_receipt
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


ADJUSTMENTS = ("cgst", "sgst", "igst", "service_charge", "discount")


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


def run_passes(rgb_image, results, fast_mode, max_passes=8):
    for variant_name, image in create_variants(rgb_image):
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
        first, second = results[-2:]
        if (fast_mode and is_strong_result(first) and is_strong_result(second)
                and receipt_signature(first["parsed"]) == receipt_signature(second["parsed"])):
            print("SplitMate OCR early exit: matching validated readings", flush=True)
            return True

        print(f"SplitMate OCR continue: {strong_result_reasons(first)} / {strong_result_reasons(second)}; agreement={receipt_signature(first['parsed']) == receipt_signature(second['parsed'])}", flush=True)
        if len(results) >= max_passes:
            break
    return False


def read_receipt(image_file):
    started = perf_counter()
    fast_mode = os.getenv("OCR_FAST_MODE", "1") == "1"
    try:
        max_dimension = max(1200, min(4000, int(os.getenv("OCR_MAX_DIMENSION", "2000"))))
    except ValueError:
        max_dimension = 2000
    # Preserve original resolution for exhaustive mode and fallback.
    original = prepare_image(image_file, 4000)
    rgb_image = original
    if fast_mode and max(original.shape[:2]) > max_dimension:
        scale = max_dimension / max(original.shape[:2])
        rgb_image = cv2.resize(original, (max(1, round(original.shape[1] * scale)),
                                         max(1, round(original.shape[0] * scale))),
                               interpolation=cv2.INTER_AREA)
    results = []

    accepted = run_passes(rgb_image, results, fast_mode,
                          max_passes=2 if rgb_image is not original else 8)
    if fast_mode and not accepted and rgb_image is not original:
        print("SplitMate OCR: full-resolution fallback", flush=True)
        fallback = []
        run_passes(original, fallback, False)
        results.extend(fallback)
        selection = fallback
    else:
        selection = results[-2:] if accepted else results

    best = max(
        selection,
        key=lambda result: result["score"],
    )

    items = [
        dict(item)
        for item in best["parsed"]["items"]
    ]

    price_candidates = collect_price_candidates(
        best["image"],
        best["lines"],
        items,
        force=not fast_mode or not accepted or not is_strong_result(best),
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
            "reconstruction": "position_based",
            "item_count": len(items),
        },
    }
