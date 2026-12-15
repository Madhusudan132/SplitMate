
import { parseReceipt } from "./src/services/receiptParser.js";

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

const result = parseReceipt(rawText);

console.log(JSON.stringify(result, null, 2));

if (
  result.items.length !== 3 ||
  result.items[1].quantity !== 2 ||
  result.items[1].total_price !== "160.00" ||
  result.summary.subtotal !== "600.00" ||
  result.summary.total !== "630.00"
) {
  throw new Error("Receipt parser test failed.");
}

console.log("\nReceipt parser test passed.");
