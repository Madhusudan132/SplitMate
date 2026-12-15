/**
 * SplitMate Offline Receipt Parser
 *
 * Header-aware receipt parser based on the Django
 * receipt_parser.py implementation.
 *
 * Monetary calculations use integer paise.
 * Missing amounts are never guessed.
 */

const NUM =
  /^(?:₹|¥|Rs\.?|INR|\$|=|®)?\s*([+-]?\d[\d,]*(?:\.\d{1,2})?)$/i;

const SUMMARY = [
  ["subtotal", /^(?:sub|sud)[\s-]*total\b/i],
  ["cgst", /^cgst\b/i],
  ["sgst", /^sgst\b/i],
  ["igst", /^igst\b/i],
  ["gst", /^gst\b(?!\s*(?:no|in))/i],
  ["discount", /^(?:discount|less)\b/i],
  ["service_charge", /^service\s*charge\b/i],
  ["rounding_adjustment", /^round\s*(?:off|ing)?\b/i],
  ["taxable_amount", /^taxable\s*amount\b/i],
  ["total", /^(?:grand\s*total|net\s*total|total)\b/i],
  ["amount_payable", /^amount\s*payable\b/i],
];

const META =
  /^(?:receipt|invoice|tax invoice|bill\s*(?:no|date)|order\s*no|table|date|time|cashier|steward|no\.\s*of\s*pax|customer|name\s*:|payment|amount paid|transaction|upi|thank|visit again|you saved|save paper|\*+save|gstin|gst\s*no|fssai|ph\s*:|phone|mobile|address|counter)(?:\b|(?<=:))/i;

const CATEGORY =
  /^(?:main course|starters?|breads?|rice\s*&\s*sides|drinks?|desserts?|beverages?|appetizers?|soups?|salads?)\s*:?$/i;

const HEADER =
  /\b(?:s\.?\s*no\.?|slt|sl\.?|serial\s*(?:no)?|item(?:\s+description)?|description|product(?:\s+name)?|qty|quantity|unit\s*price|rate|price|amount|line\s*total|total)\b/gi;


// --------------------------------------------------
// 1. Monetary utilities
// --------------------------------------------------

function amount(token) {
  const match = String(token ?? "")
    .trim()
    .match(NUM);

  if (!match) {
    return null;
  }

  const normalized = match[1].replace(/,/g, "");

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

function fmt(value) {
  if (!Number.isSafeInteger(value)) {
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

function quantity(token) {
  const value = String(token ?? "").trim();

  return /^[1-9]\d{0,3}$/.test(value)
    ? Number(value)
    : null;
}


// --------------------------------------------------
// 2. Detect receipt column layout
// --------------------------------------------------

function headerLayout(line) {
  const hits = [...line.matchAll(HEADER)].map(
    (match) => match[0].toLowerCase()
  );

  const hasItemColumn = hits.some(
    (value) =>
      value.startsWith("item") ||
      value.startsWith("description") ||
      value.startsWith("product")
  );

  if (!hasItemColumn) {
    return null;
  }

  const cols = [];
  let serial = false;

  for (const value of hits) {
    if (
      value.startsWith("item") ||
      value.startsWith("description") ||
      value.startsWith("product")
    ) {
      continue;
    }

    if (
      value.startsWith("s.") ||
      value.startsWith("s no") ||
      value.startsWith("sno") ||
      value.startsWith("sl") ||
      value.startsWith("serial")
    ) {
      serial = true;
    } else if (
      value === "qty" ||
      value === "quantity"
    ) {
      cols.push("qty");
    } else if (
      value === "rate" ||
      value === "unit price" ||
      value === "price"
    ) {
      cols.push("rate");
    } else {
      cols.push("total");
    }
  }

  if (!cols.length) {
    return null;
  }

  return { serial, cols };
}

function isStandardLayout(cols) {
  return (
    cols.length === 3 &&
    cols[0] === "qty" &&
    cols[1] === "rate" &&
    cols[2] === "total"
  );
}


// --------------------------------------------------
// 3. Construct normalized receipt item
// --------------------------------------------------

function makeItem(
  name,
  q,
  total,
  rate = null,
  raw = null,
  review = false
) {
  name = String(name ?? "")
    .replace(/^[\s\-:|.,]+|[\s\-:|.,]+$/g, "");

  if (
    !/[A-Za-z]/.test(name) ||
    META.test(name) ||
    CATEGORY.test(name)
  ) {
    return null;
  }

  if (
    total !== null &&
    (!Number.isSafeInteger(total) || total < 0)
  ) {
    total = null;
  }

  if (
    rate !== null &&
    (!Number.isSafeInteger(rate) || rate < 0)
  ) {
    rate = null;
    review = true;
  }

  if (
    rate !== null &&
    total !== null &&
    q !== null
  ) {
    const calculated = rate * q;

    if (
      !Number.isSafeInteger(calculated) ||
      Math.abs(calculated - total) > 1
    ) {
      review = true;
    }
  }

  const item = {
    name,

    quantity: q,

    total_price:
      total !== null ? fmt(total) : null,

    needs_review: Boolean(
      review || total === null || q === null
    ),

    raw_price: raw,
  };

  if (rate !== null) {
    item.unit_price = fmt(rate);
  }

  return item;
}


// --------------------------------------------------
// 4. Parse receipt item rows
// --------------------------------------------------

function parseRow(line, layout = null) {
  let tokens = line.trim().split(/\s+/);

  if (layout) {
    const { serial, cols } = layout;

    let prefixReview = false;

    // Recover numbered rows with short OCR artifacts.
    if (serial) {
      const match = line.match(
        /^((?:[^\w\s]+\s*|[A-Za-z]\s+|\d+\s+){0,4})(\d{1,4})[.!)]?\s+(?=[A-Za-z])/
      );

      if (!match) {
        return null;
      }

      prefixReview = Boolean(match[1].trim());

      tokens = line
        .slice(match[0].length)
        .trim()
        .split(/\s+/);
    }

    // Recover item names and totals when numeric
    // columns have been merged by OCR.
    if (
      serial &&
      isStandardLayout(cols) &&
      tokens.length >= 3
    ) {
      const tail = amount(tokens.at(-1));
      const merged = tokens.at(-2);

      if (
        tail !== null &&
        /^\d[\d,.]*[)\]}]+$/.test(merged)
      ) {
        return makeItem(
          tokens.slice(0, -2).join(" "),
          null,
          tail,
          null,
          tokens.at(-1),
          true
        );
      }
    }

    if (tokens.length <= cols.length) {
      return null;
    }

    const name = tokens
      .slice(0, -cols.length)
      .join(" ");

    const values = Object.create(null);

    cols.forEach((column, index) => {
      values[column] =
        tokens[tokens.length - cols.length + index];
    });

    const hasQty = Object.hasOwn(values, "qty");
    const hasRate = Object.hasOwn(values, "rate");
    const hasTotal = Object.hasOwn(values, "total");

    let q = hasQty
      ? quantity(values.qty)
      : 1;

    let rate = hasRate
      ? amount(values.rate)
      : null;

    let total = hasTotal
      ? amount(values.total)
      : null;

    const recovered = q === null;

    // Recover quantity only when the arithmetic
    // gives an exact positive integer.
    if (recovered) {
      if (
        !serial ||
        !isStandardLayout(cols) ||
        total === null
      ) {
        return null;
      }

      if (
        rate !== null &&
        rate > 0 &&
        total > 0 &&
        total % rate === 0
      ) {
        const ratio = total / rate;

        if (ratio >= 1 && ratio <= 9999) {
          q = ratio;
        }
      }
    }

    let derived = false;

    // An explicit rate may be used to derive a total.
    // Derived amounts always require manual review.
    if (
      !hasTotal &&
      rate !== null &&
      q !== null
    ) {
      const calculated = rate * q;

      if (Number.isSafeInteger(calculated)) {
        total = calculated;
        derived = true;
      }
    }

    return makeItem(
      name,
      q,
      total,
      rate,
      values.total ?? null,
      prefixReview ||
        recovered ||
        derived ||
        !hasQty ||
        (hasRate && rate === null)
    );
  }

  // ----------------------------------------------
  // Headerless receipt rows
  // ----------------------------------------------

  if (tokens.length < 2) {
    return null;
  }

  const raw = tokens.at(-1);
  const total = amount(raw);

  if (total === null || total < 0) {
    return null;
  }

  // Require a recognizable monetary token.
  if (!/[.,₹$]|^(?:rs|inr)/i.test(raw)) {
    return null;
  }

  let name = tokens.slice(0, -1).join(" ");
  let q = 1;

  const match = name.match(
    /^(\d{1,3})\s*[x×]\s*(.+)$/i
  );

  if (match) {
    q = quantity(match[1]);
    name = match[2];
  }

  return makeItem(
    name,
    q,
    total,
    null,
    raw,
    true
  );
}


// --------------------------------------------------
// 5. Clean OCR artifacts before summary labels
// --------------------------------------------------

function cleanSummaryLine(line) {
  return line.replace(
    /^(?:(?:[^\w\s]+|[A-Za-z]{1,2}|\d{1,2})\s+){1,4}(?=(?:su[bd][\s-]*total|discount|taxable\s*amount|[cis]?gst|grand\s*total|net\s*total|amount\s*payable)\b)/i,
    ""
  );
}


// --------------------------------------------------
// 6. Main receipt parser
// --------------------------------------------------

export function parseReceipt(rawText) {
  const items = [];
  const summary = {};

  let layout = null;
  let finished = false;

  // Used to recover multiline item names.
  let previousItem = null;

  if (typeof rawText !== "string") {
    return { items, summary };
  }

  const lines = rawText.split(/\r\n|\n|\r/);

  for (const raw of lines) {
    let line = raw
      .replace(/\s+/g, " ")
      .trim();

    // Remove trailing OCR artifacts.
    line = line
      .replace(/[|:;’]+\s*$/u, "")
      .trim();

    if (!line) {
      continue;
    }

    line = line.replace(
      /^mode\s*:\s*\w+\s+(?=total\b)/i,
      ""
    );


    // --------------------------------------------
    // Detect receipt headers
    // --------------------------------------------

    if (!finished) {
      const newLayout = headerLayout(line);

      if (newLayout) {
        previousItem = null;
        layout = newLayout;
        continue;
      }
    }


    // --------------------------------------------
    // Extract printed total quantity
    // --------------------------------------------

    // Example:
    // Total Qty: 22 Sub Total 2380.00

    const count = line.match(
      /^total\s*(?:qty\.?|quantity|items?)\s*:?\s*(\d+)\b/i
    );

    if (count) {
      summary.total_quantity = Number(count[1]);

      finished = true;

      // Preserve remaining summary information.
      line = line
        .slice(count[0].length)
        .trim();

      if (!line) {
        continue;
      }
    }


    // --------------------------------------------
    // Extract financial summary
    // --------------------------------------------

    let matched = false;

    const summaryLine = cleanSummaryLine(line);

    for (const [key, pattern] of SUMMARY) {
      if (!pattern.test(summaryLine)) {
        continue;
      }

      finished = true;
      matched = true;

      const tail = summaryLine
        .split(/\s+/)
        .at(-1);

      let value = amount(tail);

      const allowsNegative =
        key === "discount" ||
        key === "rounding_adjustment";

      if (
        value === null ||
        (value < 0 && !allowsNegative)
      ) {
        summary[`${key}_raw`] = tail;

        summary[`${key}_needs_review`] = true;
      } else {
        if (key === "discount") {
          value = Math.abs(value);
        }

        const isTax = [
          "gst",
          "cgst",
          "sgst",
          "igst",
        ].includes(key);

        // Combine repeated tax components.
        if (
          isTax &&
          Object.hasOwn(summary, key)
        ) {
          const previous = amount(summary[key]);

          if (previous !== null) {
            value += previous;
          }
        }

        if (!Number.isSafeInteger(value)) {
          summary[`${key}_raw`] = tail;

          summary[`${key}_needs_review`] = true;

          break;
        }

        summary[key] = fmt(value);

        if (
          key === "gst" ||
          key === "rounding_adjustment" ||
          key === "amount_payable"
        ) {
          summary[`${key}_needs_review`] = true;
        }
      }

      break;
    }


    // --------------------------------------------
    // Ignore metadata and receipt footer
    // --------------------------------------------

    if (
      matched ||
      finished ||
      META.test(line) ||
      CATEGORY.test(line)
    ) {
      previousItem = null;
      continue;
    }

    if (
      !layout &&
      /\b(?:road|street|hubli|bengaluru|karnataka|gstin)\b/i.test(
        line
      )
    ) {
      continue;
    }


    // --------------------------------------------
    // Parse receipt item
    // --------------------------------------------

    const item = parseRow(line, layout);

    if (item) {
      items.push(item);

      previousItem = item;
    }


    // --------------------------------------------
    // Recover multiline item names
    // --------------------------------------------

    else if (
      layout &&
      previousItem &&
      /^[A-Za-z][A-Za-z\s()\d./&+-]*$/.test(line) &&
      !/\d+[.,]\d{2}\b/.test(line) &&
      !/^(?:total|tax|gst|bill|cash|balance|paid|change)\b/i.test(
        line
      )
    ) {
      // Examples:
      //
      // Kingfisher 1 140.00 140.00
      // Premium (650ml)
      //
      // Paneer Butter 1 190.00 190.00
      // Masala

      previousItem.name += " " + line;

      // Continuation detection is heuristic.
      // Preserve the recovered item for manual review.
      previousItem.needs_review = true;
    } else {
      previousItem = null;
    }
  }


  // ----------------------------------------------
  // Return Django-compatible parsed response
  // ----------------------------------------------

  return {
    items,
    summary,
  };
}

export default parseReceipt;