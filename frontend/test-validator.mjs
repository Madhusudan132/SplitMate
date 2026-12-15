
import assert from "node:assert/strict";

import {
  validateReceipt,
} from "./src/services/receiptValidator.js";

import {
  parseReceipt,
} from "./src/services/receiptParser.js";

const rawText = `
RESTAURANT BILL
Item Qty Rate Amount
Paneer Curry 1 360.00 360.00
Butter Naan 2 80.00 160.00
Water Bottle 1 80.00 80.00
Subtotal 600.00
CGST 15.00
SGST 15.00
Grand Total 630.00
`;

const { items, summary } = parseReceipt(rawText);

let passed = 0;

function test(name, callback) {
  callback();
  passed++;
  console.log(`PASS: ${name}`);
}


// TEST 1: Correct receipt

test("Correct receipt", () => {
  const result = validateReceipt(items, summary);

  assert.equal(result.detected_total, "600.00");
  assert.equal(result.subtotal_matches, true);
  assert.equal(result.calculated_grand_total, "630.00");
  assert.equal(result.grand_total_matches, true);
  assert.equal(result.ready_to_split, true);
});


// TEST 2: Incorrect subtotal

test("Incorrect subtotal", () => {
  const result = validateReceipt(items, {
    ...summary,
    subtotal: "650.00",
  });

  assert.equal(result.subtotal_matches, false);
  assert.equal(result.difference, "-50.00");
  assert.equal(result.ready_to_split, false);
});


// TEST 3: Missing price

test("Missing item price", () => {
  const modified = items.map((item, index) =>
    index === 1
      ? { ...item, total_price: null }
      : item
  );

  const result = validateReceipt(modified, summary);

  assert.deepEqual(result.missing_price_indices, [1]);
  assert.equal(result.ready_to_split, false);
});


// TEST 4: Quantity and unit price mismatch

test("Quantity and unit price mismatch", () => {
  const modified = items.map((item, index) =>
    index === 1
      ? { ...item, quantity: 3 }
      : item
  );

  const result = validateReceipt(modified, summary);

  assert.ok(result.review_item_indices.includes(1));
  assert.equal(result.ready_to_split, false);
});


// TEST 5: Discount

test("Discount calculation", () => {
  const result = validateReceipt(items, {
    ...summary,
    discount: "50.00",
    total: "580.00",
  });

  assert.equal(result.calculated_grand_total, "580.00");
  assert.equal(result.ready_to_split, true);
});


// TEST 6: Service charge

test("Service charge calculation", () => {
  const result = validateReceipt(items, {
    ...summary,
    service_charge: "30.00",
    total: "660.00",
  });

  assert.equal(result.calculated_grand_total, "660.00");
  assert.equal(result.ready_to_split, true);
});


// TEST 7: Combined GST

test("Combined GST calculation", () => {
  const result = validateReceipt(items, {
    subtotal: "600.00",
    gst: "30.00",
    total: "630.00",
  });

  assert.equal(result.calculated_grand_total, "630.00");
  assert.equal(result.ready_to_split, true);
});


// TEST 8: Duplicate GST

test("Duplicate GST detection", () => {
  const result = validateReceipt(items, {
    ...summary,
    gst: "30.00",
  });

  assert.equal(result.ready_to_split, false);
  assert.equal(result.calculated_grand_total, null);

  assert.ok(
    result.issues.some((issue) =>
      issue.includes("duplicate tax")
    )
  );
});


// TEST 9: Negative round-off

test("Negative round-off", () => {
  const result = validateReceipt(items, {
    ...summary,
    rounding_adjustment: "-0.50",
    total: "629.50",
  });

  assert.equal(result.calculated_grand_total, "629.50");
  assert.equal(result.grand_total_matches, true);
});


// TEST 10: Incorrect grand total

test("Incorrect grand total", () => {
  const result = validateReceipt(items, {
    ...summary,
    total: "700.00",
  });

  assert.equal(result.grand_total_matches, false);
  assert.equal(result.ready_to_split, false);
});


// TEST 11: OCR currency-symbol error

test("OCR rupee symbol correction suggestion", () => {
  const result = validateReceipt(items, {
    ...summary,
    total: "7630.00",
  });

  assert.equal(result.ready_to_split, false);
  assert.equal(result.suggested_corrections.length, 1);

  assert.equal(
    result.suggested_corrections[0].suggested,
    "630.00"
  );
});


// TEST 12: Missing printed grand total

test("Missing printed grand total", () => {
  const result = validateReceipt(items, {
    subtotal: "600.00",
  });

  assert.equal(result.ready_to_split, false);
  assert.equal(result.grand_total_matches, null);
});


// TEST 13: No extracted items

test("Empty receipt", () => {
  const result = validateReceipt([], summary);

  assert.equal(result.ready_to_split, false);
  assert.ok(result.issues.includes("No items extracted"));
});


// TEST 14: Printed item count mismatch

test("Printed item count mismatch", () => {
  const result = validateReceipt(items, {
    ...summary,
    printed_item_count: 5,
  });

  assert.equal(result.ready_to_split, false);
});


// TEST 15: OCR review flag

test("OCR review flag preserved", () => {
  const modified = items.map((item, index) =>
    index === 0
      ? { ...item, needs_review: true }
      : item
  );

  const result = validateReceipt(modified, summary);

  assert.equal(result.needs_review, true);
  assert.equal(result.ready_to_split, false);
});


// TEST 16: Total before rounding and amount payable

test("Amount payable with rounding", () => {
  const result = validateReceipt(items, {
    ...summary,
    rounding_adjustment: "-0.50",
    amount_payable: "629.50",
  });

  assert.equal(result.calculated_grand_total, "629.50");
  assert.equal(result.grand_total_matches, true);
});

console.log(`\n${passed}/16 validation tests passed.`);

console.log("\nSample validation response:");

console.log(
  JSON.stringify(
    validateReceipt(items, summary),
    null,
    2
  )
);
