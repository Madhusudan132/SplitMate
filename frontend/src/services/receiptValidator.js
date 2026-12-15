
/**
 * SplitMate Offline Receipt Validator
 *
 * Based on the Django receipt_validator.py.
 * All monetary calculations use integer paise.
 * Missing prices are never invented.
 */

const CENT = 1;
const ZERO = 0;

const ADJUSTMENT_KEYS = [
  "cgst",
  "sgst",
  "igst",
  "gst",
  "service_charge",
  "discount",
  "rounding_adjustment",
];


// --------------------------------------------------
// 1. Convert monetary values to integer paise
// --------------------------------------------------

export function toAmount(value) {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean"
  ) {
    return null;
  }

  const normalized = String(value)
    .replace(/,/g, "")
    .trim();

  if (!/^[+-]?\d+(?:\.\d{1,2})?$/.test(normalized)) {
    return null;
  }

  const negative = normalized.startsWith("-");

  const unsigned = normalized.replace(/^[+-]/, "");

  const [whole, fraction = ""] = unsigned.split(".");

  const paise =
    Number(whole) * 100 +
    Number(fraction.padEnd(2, "0"));

  if (!Number.isSafeInteger(paise)) {
    return null;
  }

  return negative ? -paise : paise;
}


// --------------------------------------------------
// 2. Format paise as a decimal monetary string
// --------------------------------------------------

export function money(value) {
  if (
    value === null ||
    value === undefined ||
    !Number.isSafeInteger(value)
  ) {
    return null;
  }

  const sign = value < 0 ? "-" : "";
  const absolute = Math.abs(value);

  return (
    sign +
    Math.floor(absolute / 100) +
    "." +
    String(absolute % 100).padStart(2, "0")
  );
}

function safeAmount(value) {
  return Number.isSafeInteger(value) ? value : null;
}

function validQuantity(value) {
  if (
    typeof value !== "number" &&
    typeof value !== "string"
  ) {
    return null;
  }

  if (!/^[1-9]\d*$/.test(String(value).trim())) {
    return null;
  }

  const number = Number(value);

  return Number.isSafeInteger(number)
    ? number
    : null;
}


// --------------------------------------------------
// 3. Main receipt validation
// --------------------------------------------------

export function validateReceipt(items, summary = {}) {
  items = Array.isArray(items) ? items : [];

  summary =
    summary &&
    typeof summary === "object" &&
    !Array.isArray(summary)
      ? summary
      : {};

  let detected = ZERO;

  const missing = [];
  const review = [];
  const issues = [];
  const suggestions = [];

  let arithmeticValid = true;


  // ------------------------------------------------
  // 4. Validate individual receipt items
  // ------------------------------------------------

  items.forEach((item, index) => {
    item = item ?? {};

    const price = toAmount(item.total_price);
    const unit = toAmount(item.unit_price);
    const qty = validQuantity(item.quantity);

    const validName =
      typeof item.name === "string" &&
      item.name.trim().length > 0;

    if (price === null || price < 0) {
      missing.push(index);
    } else {
      const nextTotal = safeAmount(detected + price);

      if (nextTotal === null) {
        arithmeticValid = false;
      } else {
        detected = nextTotal;
      }
    }

    let priceMismatch = false;

    if (
      unit !== null &&
      price !== null &&
      qty !== null
    ) {
      const calculated = safeAmount(unit * qty);

      priceMismatch =
        calculated === null ||
        Math.abs(calculated - price) > CENT;
    }

    const invalidUnit =
      item.unit_price !== undefined &&
      item.unit_price !== null &&
      (unit === null || unit < 0);

    if (
      item.needs_review ||
      !validName ||
      qty === null ||
      priceMismatch ||
      invalidUnit
    ) {
      review.push(index);
    }
  });

  if (!arithmeticValid) {
    issues.push("Item total exceeds supported monetary range");
  }


  // ------------------------------------------------
  // 5. Read printed receipt amounts
  // ------------------------------------------------

  const subtotal = toAmount(summary.subtotal);
  const total = toAmount(summary.total);
  const payable = toAmount(summary.amount_payable);

  for (const [key, value] of [
    ["subtotal", subtotal],
    ["total", total],
    ["amount_payable", payable],
  ]) {
    if (
      Object.hasOwn(summary, key) &&
      (value === null || value < 0)
    ) {
      issues.push(`Unreadable or invalid ${key}`);
    }
  }


  // ------------------------------------------------
  // 6. Detect duplicate GST
  // ------------------------------------------------

  const duplicateGST =
    Object.hasOwn(summary, "gst") &&
    ["cgst", "sgst", "igst"].some((key) =>
      Object.hasOwn(summary, key)
    );

  if (duplicateGST) {
    issues.push(
      "Generic and component GST both present; check for duplicate tax"
    );
  }


  // ------------------------------------------------
  // 7. Validate financial adjustments
  // ------------------------------------------------

  let adjustments = ZERO;

  let valid = !duplicateGST;

  for (const key of ADJUSTMENT_KEYS) {
    const exists = Object.hasOwn(summary, key);

    const needsReview = Boolean(
      summary[`${key}_needs_review`]
    );

    if (!exists && !needsReview) {
      continue;
    }

    const value = toAmount(summary[key]);

    const allowsNegative =
      key === "discount" ||
      key === "rounding_adjustment";

    if (
      value === null ||
      (value < 0 && !allowsNegative)
    ) {
      valid = false;

      issues.push(`Unreadable or invalid ${key}`);

      continue;
    }

    const adjustment =
      key === "discount"
        ? -Math.abs(value)
        : value;

    const nextAdjustment = safeAmount(
      adjustments + adjustment
    );

    if (nextAdjustment === null) {
      valid = false;

      issues.push(
        "Financial adjustments exceed supported monetary range"
      );

      continue;
    }

    adjustments = nextAdjustment;
  }

  const rounding =
    toAmount(summary.rounding_adjustment) ?? ZERO;


  // ------------------------------------------------
  // 8. Determine expected item subtotal
  // ------------------------------------------------

  let expected = subtotal;

  let compared =
    subtotal !== null ? "subtotal" : null;

  if (expected === null && valid) {
    if (payable !== null) {
      expected = safeAmount(
        payable - adjustments
      );

      compared =
        "amount_payable_minus_adjustments";
    } else if (total !== null) {
      expected = safeAmount(
        total -
          adjustments +
          (
            Object.hasOwn(summary, "amount_payable")
              ? rounding
              : ZERO
          )
      );

      compared = ADJUSTMENT_KEYS.some((key) =>
        Object.hasOwn(summary, key)
      )
        ? "total_minus_adjustments"
        : "total";
    }
  }

  if (expected !== null && expected < 0) {
    issues.push("Negative expected subtotal");
  }


  // ------------------------------------------------
  // 9. Compare detected and expected subtotal
  // ------------------------------------------------

  const diff =
    expected !== null &&
    missing.length === 0 &&
    items.length > 0 &&
    arithmeticValid
      ? safeAmount(detected - expected)
      : null;

  const matches =
    diff !== null
      ? Math.abs(diff) <= CENT
      : null;


  // ------------------------------------------------
  // 10. Calculate grand total
  // ------------------------------------------------

  const base =
    subtotal !== null
      ? subtotal
      : items.length > 0 &&
          missing.length === 0 &&
          arithmeticValid
        ? detected
        : null;

  const calculated =
    base !== null && valid
      ? safeAmount(base + adjustments)
      : null;

  if (
    base !== null &&
    valid &&
    calculated === null
  ) {
    issues.push(
      "Grand total exceeds supported monetary range"
    );
  }

  if (calculated !== null && calculated < 0) {
    issues.push("Negative calculated grand total");
  }


  // ------------------------------------------------
  // 11. Validate printed grand total
  // ------------------------------------------------

  let grandMatches = null;

  if (calculated !== null) {
    const printedAmounts = [
      {
        field: "total",
        printed: total,
        target:
          payable !== null
            ? safeAmount(calculated - rounding)
            : calculated,
      },
      {
        field: "amount_payable",
        printed: payable,
        target: calculated,
      },
    ];

    for (const {
      field,
      printed,
      target,
    } of printedAmounts) {
      if (printed === null) {
        continue;
      }

      const ok =
        target !== null &&
        Math.abs(printed - target) <= CENT;

      grandMatches =
        grandMatches === null
          ? ok
          : grandMatches && ok;

      if (!ok) {
        issues.push(
          `${field} does not match calculated amount`
        );

        // Possible OCR error:
        // Rupee symbol recognized as the digit 7.
        const raw = money(printed);

        if (
          raw &&
          raw.startsWith("7") &&
          target !== null &&
          target >= 0 &&
          toAmount(raw.slice(1)) === target &&
          matches === true &&
          missing.length === 0
        ) {
          suggestions.push({
            field,
            original: raw,
            suggested: money(target),
            reason:
              "Possible rupee symbol recognized as 7; verify against receipt.",
          });
        }
      }
    }
  }


  // ------------------------------------------------
  // 12. Additional receipt checks
  // ------------------------------------------------

  if (items.length === 0) {
    issues.push("No items extracted");
  }

  if (total === null && payable === null) {
    issues.push("Printed grand total is missing");
  }

  const count = summary.printed_item_count;

  if (
    count !== undefined &&
    count !== null
  ) {
    const printedCount = toAmount(count);

    if (
      printedCount === null ||
      printedCount !== items.length * 100
    ) {
      issues.push(
        "Printed item count differs from extracted rows"
      );
    }
  }

  const summaryReview = Object.entries(summary).some(
    ([key, value]) =>
      key.endsWith("_needs_review") &&
      Boolean(value)
  );


  // ------------------------------------------------
  // 13. Final validation decision
  // ------------------------------------------------

  const needs = Boolean(
    missing.length > 0 ||
    review.length > 0 ||
    issues.length > 0 ||
    summaryReview ||
    matches !== true ||
    grandMatches !== true ||
    !arithmeticValid
  );

  let message;

  if (missing.length > 0) {
    message =
      "Some item prices are missing. Review them before splitting.";
  } else if (matches === false) {
    message =
      "Extracted item prices do not match the printed receipt amount.";
  } else if (matches === null) {
    message =
      "Could not verify the receipt total.";
  } else if (needs) {
    message =
      "Review receipt amounts and OCR warnings before splitting.";
  } else {
    message =
      "Amounts are consistent with the printed receipt.";
  }


  // ------------------------------------------------
  // 14. Django-compatible response
  // ------------------------------------------------

  return {
    detected_total: arithmeticValid
      ? money(detected)
      : null,

    subtotal_matches: matches,

    difference: money(diff),

    compared_with: compared,

    expected_amount: money(expected),

    missing_price_indices: missing,

    review_item_indices: review,

    needs_review: needs,

    ready_to_split: !needs,

    message,

    calculated_grand_total: money(calculated),

    grand_total_matches: grandMatches,

    issues,

    suggested_corrections: suggestions,
  };
}

export default validateReceipt;
