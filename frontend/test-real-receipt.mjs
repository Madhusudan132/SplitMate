import assert from "node:assert/strict";
import { parseReceipt } from "./src/services/receiptParser.js";

const rawText = `
R B P FAMILY BAR AND
RESTVURANT              ’
No67 13th cross 29th main
madeshwara nagar BTM layout 2nd
stage
Name:
Date: 29/11/26     Dine In: C85
15:41
Cashier: Gagan    Bill No.: 17
Item               Qty. Price Amount
Guntur Chicken        1 230.00 230.00
Kingfisher            1 140.00 140.00
Premium (650ml)                                :
Crispy Corn           1 180.00 180.00   |
Gobi Manchurian     1 160.00 160.00
Babycorn Chilli       1 170.00 170.00
750MI Soft Drinks 1     60.00    60.00
Butter Naan          8     50.00 400.00
Paneer Butter        1 190.00 190.00
Masala
Veg Kadal            1 170.00 170.00
Chicken Mughalai    1 260.00 260.00
1Ltr Water            1     20.00     20.00
Jeera Rice           1 150.00 150.00
Ghee Rice            1 170.00 170.00
Fresh Lime Soda     2    40.00    80.00
Total Qty: 22 Sub Total 2380.00
Grand Total ¥ 2380.00
Thanks
`;

const result = parseReceipt(rawText);

console.log("\n===== EXTRACTED ITEMS =====\n");

console.table(result.items);

console.log("\n===== RECEIPT SUMMARY =====\n");

console.log(JSON.stringify(result.summary, null, 2));

const totalQuantity = result.items.reduce(
  (sum, item) => sum + Number(item.quantity || 0),
  0
);

const totalPaise = result.items.reduce(
  (sum, item) =>
    sum + Math.round(Number(item.total_price || 0) * 100),
  0
);

const totalAmount = totalPaise / 100;

console.log("\n===== CALCULATED RESULTS =====\n");

console.log("Item count:", result.items.length);
console.log("Total quantity:", totalQuantity);
console.log("Calculated amount:", totalAmount.toFixed(2));
console.log("Printed subtotal:", result.summary.subtotal);
console.log("Printed grand total:", result.summary.total);

console.log("\n===== REGRESSION TESTS =====\n");

const tests = [
  [
    "All 14 items extracted",
    () => assert.equal(result.items.length, 14),
  ],
  [
    "Total quantity is 22",
    () => assert.equal(totalQuantity, 22),
  ],
  [
    "Calculated subtotal is 2380",
    () => assert.equal(totalPaise, 238000),
  ],
  [
    "Crispy Corn recovered",
    () =>
      assert.ok(
        result.items.some(
          (item) =>
            item.name === "Crispy Corn" &&
            item.total_price === "180.00"
        )
      ),
  ],
  [
    "Kingfisher multiline name recovered",
    () =>
      assert.ok(
        result.items.some(
          (item) =>
            item.name === "Kingfisher Premium (650ml)"
        )
      ),
  ],
  [
    "Paneer Butter Masala recovered",
    () =>
      assert.ok(
        result.items.some(
          (item) => item.name === "Paneer Butter Masala"
        )
      ),
  ],
  [
    "Printed subtotal extracted",
    () => assert.equal(result.summary.subtotal, "2380.00"),
  ],
  [
    "Printed grand total extracted",
    () => assert.equal(result.summary.total, "2380.00"),
  ],
];

let passed = 0;

for (const [name, test] of tests) {
  try {
    test();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (error) {
    console.log(`FAIL: ${name}`);
    console.log(`      ${error.message}`);
  }
}

console.log(`\n${passed}/${tests.length} tests passed.`);

if (passed !== tests.length) {
  process.exitCode = 1;
}