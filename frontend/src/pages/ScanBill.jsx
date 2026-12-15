import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  Camera,
  Upload,
  ImagePlus,
  ScanText,
  X,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  LoaderCircle,
  Plus,
  Trash2,
  Save,
} from "lucide-react";

import BillProgress from "../components/BillProgress";
import { scanReceiptOffline } from "../services/offlineOCR.js";

const API_URL = `${
  import.meta.env.VITE_API_URL ||
  "http://127.0.0.1:8000"
}`.replace(/\/$/, "") + "/api/scan-receipt/";

const STORAGE_KEY = "splitmate_reviewed_receipt";

const OFFLINE_MESSAGE =
  "You're offline. Receipt scanning will use the on-device OCR engine.";

const CHARGES = [
  { key: "gst", label: "GST (combined)" },
  { key: "cgst", label: "CGST" },
  { key: "sgst", label: "SGST" },
  { key: "igst", label: "IGST" },
  { key: "service_charge", label: "Service charge" },
  { key: "discount", label: "Discount" },
  { key: "round_off", label: "Rounding adjustment" },
];

const emptyCharges = {
  gst: "0.00",
  cgst: "0.00",
  sgst: "0.00",
  igst: "0.00",
  service_charge: "0.00",
  discount: "0.00",
  round_off: "0.00",
};

// Convert rupees into integer paise.
function toPaise(value, allowNegative = false) {
  const text = String(value ?? "").trim();

  const pattern = allowNegative
    ? /^-?\d+(?:\.\d{1,2})?$/
    : /^\d+(?:\.\d{1,2})?$/;

  if (!pattern.test(text)) {
    return null;
  }

  const negative = text.startsWith("-");
  const unsigned = negative ? text.slice(1) : text;

  const [rupees, decimals = ""] = unsigned.split(".");

  const result =
    Number(rupees) * 100 +
    Number(decimals.padEnd(2, "0"));

  if (!Number.isSafeInteger(result)) {
    return null;
  }

  return negative ? -result : result;
}

function asAmount(paise) {
  return (paise / 100).toFixed(2);
}

function money(paise) {
  if (paise === null || !Number.isFinite(paise)) {
    return "—";
  }

  const negative = paise < 0 ? "-" : "";

  return `${negative}₹${(
    Math.abs(paise) / 100
  ).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function makeItem(item = {}) {
  return {
    id:
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random()}`,

    name: String(item.name ?? ""),
    quantity: String(item.quantity ?? 1),

    total_price:
      item.total_price == null
        ? ""
        : String(item.total_price),

    raw_price: item.raw_price ?? "",
    needs_review: Boolean(item.needs_review),
  };
}

function getInitialCharges(summary = {}) {
  const result = { ...emptyCharges };

  for (const { key } of CHARGES) {
    const sourceKey = key === "round_off" ? "rounding_adjustment" : key;
    const value = summary[sourceKey] ?? summary[key];
    if (value == null && (summary[`${sourceKey}_needs_review`] || summary[`${key}_needs_review`])) {
      result[key] = "";
    }

    if (value !== null && value !== undefined) {
      result[key] = String(value);
    }
  }

  return result;
}

export default function ScanBill() {
  const navigate = useNavigate();

  const cameraRef = useRef(null);
  const uploadRef = useRef(null);

  const [image, setImage] = useState(null);
  const [file, setFile] = useState(null);

  const [error, setError] = useState("");
  const [scanning, setScanning] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [scanProgress, setScanProgress] = useState(0);
  const [scanMessage, setScanMessage] = useState("");
  const [scanSource, setScanSource] = useState("");

  const scanDisabled = !file || scanning;
  useEffect(() => {
    const syncConnection = () => {
      setOnline(navigator.onLine);
      setError((current) => current === OFFLINE_MESSAGE ? "" : current);
    };
    window.addEventListener("online", syncConnection);
    window.addEventListener("offline", syncConnection);
    syncConnection();
    return () => {
      window.removeEventListener("online", syncConnection);
      window.removeEventListener("offline", syncConnection);
    };
  }, []);

  const [scanResult, setScanResult] = useState(null);
  const [reviewItems, setReviewItems] = useState([]);

  const [expectedSubtotal, setExpectedSubtotal] =
    useState("");

  const [charges, setCharges] = useState({
    ...emptyCharges,
  });

  const [expectedTotal, setExpectedTotal] = useState("");

  const [confirmed, setConfirmed] = useState(false);
  const [saved, setSaved] = useState(false);

  // Release temporary image URLs.
  useEffect(() => {
    return () => {
      if (image) {
        URL.revokeObjectURL(image);
      }
    };
  }, [image]);

  function resetReview() {
    setScanResult(null);
    setReviewItems([]);
    setExpectedSubtotal("");
    setCharges({ ...emptyCharges });
    setExpectedTotal("");
    setConfirmed(false);
    setSaved(false);
  }

  function invalidateConfirmation() {
    setConfirmed(false);
    setSaved(false);
  }

  // Select image from camera or gallery.
  function handleImage(event) {
    const selected = event.target.files?.[0];

    event.target.value = "";

    if (!selected) return;

    if (!selected.type.startsWith("image/")) {
      setError("Please select a valid image.");
      return;
    }

    if (selected.size > 10 * 1024 * 1024) {
      setError("Image must be smaller than 10 MB.");
      return;
    }

    resetReview();
    setError("");

    setFile(selected);
    setImage(URL.createObjectURL(selected));
  }

  function removeImage() {
    if (scanning) return;

    setFile(null);
    setImage(null);
    setError("");

    resetReview();
  }


  // Scan receipt using online or offline OCR.
  async function scanReceipt() {
    if (!file || scanning) {
      if (!file) {
        setError("Please select a receipt first.");
      }
      return;
    }

    setScanning(true);
    setError("");
    setScanProgress(0);
    setScanMessage("Preparing receipt...");
    setScanSource("");
    resetReview();

    // Run local OCR with progress updates.
    async function runOfflineOCR() {
      setScanSource("offline");
      setScanProgress(0);
      setScanMessage("Starting on-device OCR...");

      return await scanReceiptOffline(file, {
        onProgress: ({ progress, message }) => {
          setScanProgress(progress);
          setScanMessage(message);
        },
      });
    }

    try {
      let data;

      if (!navigator.onLine) {
        // Direct offline scanning.
        setOnline(false);
        data = await runOfflineOCR();
      } else {
        // Try Django OCR first.
        setScanSource("online");
        setScanMessage("Scanning with online OCR...");

        const formData = new FormData();
        formData.append("image", file);

        const controller = new AbortController();

        const timeout = setTimeout(() => {
          controller.abort();
        }, 60000);

        try {
          const response = await fetch(API_URL, {
            method: "POST",
            body: formData,
            signal: controller.signal,
          });

          const contentType =
            response.headers.get("content-type") || "";

          if (!contentType.includes("application/json")) {
            throw new Error(
              "The scan server returned an unexpected response."
            );
          }

          data = await response.json();

          if (!response.ok || data.success === false) {
            throw new Error(
              data.error ||
              data.message ||
              "Online receipt scanning failed."
            );
          }

          setScanProgress(100);

        } catch (onlineError) {
          console.warn(
            "Online OCR failed. Switching to local OCR:",
            onlineError
          );

          setScanMessage(
            "Online OCR unavailable. Switching to offline OCR..."
          );

          clearTimeout(timeout);
          data = await runOfflineOCR();

        } finally {
          clearTimeout(timeout);
        }
      }

      if (!data || data.success === false) {
        throw new Error(
          data?.error || "Unable to scan receipt."
        );
      }

      // Both OCR engines use the same review workflow.


setScanResult(data);

      const items = Array.isArray(data.items)
        ? data.items
        : [];

      setReviewItems(items.map(makeItem));

      const summary = data.summary ?? {};

      setExpectedSubtotal(
        String(
          summary.subtotal ??
          (
            data.validation?.compared_with === "subtotal"
              ? data.validation.expected_amount
              : undefined
          ) ??
          ""
        )
      );

      setCharges(getInitialCharges(summary));

      setExpectedTotal(
        String(
          summary.amount_payable ??
          summary.total ??
          ""
        )
      );

      setScanProgress(100);
      setScanMessage("Receipt scan completed.");

    } catch (err) {
      console.error("Receipt scan failed:", err);

      setError(
        err instanceof Error
          ? err.message
          : "Unable to scan receipt. Please try again."
      );

      setScanProgress(0);
      setScanMessage("");

    } finally {
      setScanning(false);
    }
  }


  // Edit a detected food item.
  function updateItem(id, field, value) {
    setReviewItems((current) =>
      current.map((item) =>
        item.id === id
          ? { ...item, [field]: value }
          : item
      )
    );

    invalidateConfirmation();
  }

  function addItem() {
    setReviewItems((current) => [
      ...current,
      makeItem({
        name: "",
        quantity: 1,
        total_price: "",
        needs_review: true,
      }),
    ]);

    invalidateConfirmation();
  }

  function removeItem(id) {
    setReviewItems((current) =>
      current.filter((item) => item.id !== id)
    );

    invalidateConfirmation();
  }

  function updateCharge(key, value) {
    setCharges((current) => ({
      ...current,
      [key]: value,
    }));

    invalidateConfirmation();
  }

  // Validate food names, quantities and line totals.
  const itemProblems = reviewItems.map((item) => {
    const problems = [];

    if (!item.name.trim()) {
      problems.push("Enter a food name.");
    }

    const quantity = Number(item.quantity);

    if (
      !/^\d+$/.test(item.quantity) ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1
    ) {
      problems.push("Enter a valid quantity.");
    }

    if (toPaise(item.total_price) === null) {
      problems.push("Enter a valid line total.");
    }

    return problems;
  });

  const allItemsValid =
    reviewItems.length > 0 &&
    itemProblems.every(
      (problems) => problems.length === 0
    );

  // Prices represent line totals, not unit prices.
  const foodSubtotal = reviewItems.reduce(
    (sum, item) =>
      sum + (toPaise(item.total_price) ?? 0),
    0
  );

  const printedSubtotal = toPaise(expectedSubtotal);

  const subtotalMatches =
    allItemsValid &&
    printedSubtotal !== null &&
    foodSubtotal === printedSubtotal;

  // Validate taxes and adjustments.
  const chargePaise = Object.fromEntries(
    CHARGES.map(({ key }) => [
      key,
      toPaise(
        charges[key],
        key === "round_off"
      ),
    ])
  );

  const chargesValid = Object.values(
    chargePaise
  ).every((value) => value !== null);

  const duplicateTax = (chargePaise.gst ?? 0) > 0 &&
    [chargePaise.cgst, chargePaise.sgst, chargePaise.igst].some(v => (v ?? 0) > 0);

  const taxes =
    (chargePaise.gst ?? 0) +
    (chargePaise.cgst ?? 0) +
    (chargePaise.sgst ?? 0) +
    (chargePaise.igst ?? 0);

  const serviceCharge =
    chargePaise.service_charge ?? 0;

  const discount = chargePaise.discount ?? 0;
  const roundOff = chargePaise.round_off ?? 0;

  const calculatedTotal =
    foodSubtotal +
    taxes +
    serviceCharge -
    discount +
    roundOff;

  const printedTotal = toPaise(expectedTotal);

  const totalMatches =
    allItemsValid &&
    chargesValid &&
    !duplicateTax &&
    printedTotal !== null &&
    calculatedTotal >= 0 &&
    calculatedTotal === printedTotal;

  const canConfirm =
    !scanning &&
    subtotalMatches &&
    totalMatches &&
    confirmed;

  const corrections = (Array.isArray(scanResult?.validation?.suggested_corrections)
    ? scanResult.validation.suggested_corrections : []).filter(c =>
      c.field === (scanResult?.summary?.amount_payable != null ? "amount_payable" : "total") &&
      toPaise(c.suggested) !== null);

  function acceptCorrection(correction) {
    if (!allItemsValid || !chargesValid || duplicateTax || !subtotalMatches ||
        toPaise(correction.suggested) !== calculatedTotal) return;
    setExpectedTotal(String(correction.suggested));
    invalidateConfirmation();
  }

  // Store reviewed receipt for SplitBill.jsx.
  function saveReviewedReceipt() {
    if (!canConfirm) {
      setError(
        "Please verify all receipt details and confirm the checkbox."
      );
      return;
    }

    const reviewedItems = reviewItems.map((item) => ({
      name: item.name.trim(),
      quantity: Number(item.quantity),
      total_price: asAmount(
        toPaise(item.total_price)
      ),
      needs_review: false,
    }));

    const reviewedSummary = {
      subtotal: asAmount(foodSubtotal),
      gst: asAmount(chargePaise.gst),
      cgst: asAmount(chargePaise.cgst),
      sgst: asAmount(chargePaise.sgst),
      igst: asAmount(chargePaise.igst),
      service_charge: asAmount(serviceCharge),
      discount: asAmount(discount),
      round_off: asAmount(roundOff),
      total: asAmount(calculatedTotal),
    };

    const receipt = {
      items: reviewedItems,
      subtotal: reviewedSummary.subtotal,
      summary: reviewedSummary,
      grand_total: reviewedSummary.total,
      confirmed_at: new Date().toISOString(),
    };

    try {
      sessionStorage.setItem(
        STORAGE_KEY,
        JSON.stringify(receipt)
      );

      setSaved(true);
      setError("");

      navigate("/split");
    } catch {
      setSaved(false);
      setError(
        "Unable to save the reviewed receipt in this browser."
      );
    }
  }

  return (
    <div className="scan-page">

      {/* PAGE HEADER */}
      <div className="scan-header">
        <span className="section-label">
          SMART RECEIPT SCANNER
        </span>

        <h1>Scan Your Restaurant Bill</h1>

        <p>
          Upload your receipt, review food items
          and taxes, then confirm the final
          amount before splitting.
        </p>
      </div>

      {/* NEO-BRUTALIST PROGRESS INDICATOR */}
      <BillProgress
        currentStep={
          scanResult ? "review" : "scan"
        }
      />

      {/* RECEIPT UPLOAD */}
      <div className="scanner-card">

        {!image ? (
          <div className="scanner-empty">

            <div className="scanner-icon">
              <ScanText size={45} />
            </div>

            <h2>Upload Your Receipt</h2>

            <p>
              Capture a clear photo of your
              restaurant bill.
            </p>

            <div className="scanner-actions">
              <button
                type="button"
                className="camera-button"
                onClick={() =>
                  cameraRef.current?.click()
                }
                disabled={scanning}
              >
                <Camera size={20} />
                Open Camera
              </button>

              <button
                type="button"
                className="upload-button"
                onClick={() =>
                  uploadRef.current?.click()
                }
                disabled={scanning}
              >
                <Upload size={20} />
                Upload Image
              </button>
            </div>

            <div className="scanner-hint">
              <ImagePlus size={18} />
              Supports JPG, PNG and
              browser-supported images
            </div>

          </div>
        ) : (
          <div className="scanner-preview">

            <div className="preview-heading">
              <h2>Receipt Preview</h2>

              <button
                type="button"
                className="remove-image"
                onClick={removeImage}
                disabled={scanning}
                aria-label="Remove receipt"
              >
                <X size={20} />
              </button>
            </div>

            <img
              src={image}
              alt="Restaurant receipt"
              className="receipt-image"
            />

            <div className="upload-success">
              <CheckCircle2 size={18} />
              Receipt image selected
            </div>

          </div>
        )}

        {/* SCAN BUTTON */}
        <button
          type="button"
          className="scan-button"
          onClick={scanReceipt}
          disabled={scanDisabled}
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: "10px",
            width: "100%",
            maxWidth: "420px",
            margin: "24px auto",
            padding: "16px 24px",
            background: "#FF3385",
            color: "#111111",
            border: "3px solid #111111",
            borderRadius: "4px",
            boxShadow: "5px 5px 0 #111111",
            fontSize: "16px",
            fontWeight: "900",
            cursor:
              scanDisabled
                ? "not-allowed"
                : "pointer",
            opacity:
              scanDisabled ? 0.55 : 1,
          }}
        >
          {scanning ? (
            <>
              <LoaderCircle
                size={20}
                className="scan-spinner"
              />
              {scanSource === "offline"
                ? `Scanning Offline... ${scanProgress}%`
                : "Scanning Receipt..."}
            </>
          ) : (
            <>
              <ScanText size={20} />
              {online ? "Scan Receipt" : "Scan Receipt Offline"}
            </>
          )}
        </button>

        {/* OCR SCANNING PROGRESS */}
        {scanning && (
          <div role="status" aria-live="polite" style={{
            maxWidth: "420px", margin: "16px auto", padding: "16px",
            background: "#FFE1A8", color: "#111111",
            border: "3px solid #111111", borderRadius: "4px",
            boxShadow: "4px 4px 0 #111111",
          }}>
            <div style={{ display: "flex", justifyContent: "space-between",
              alignItems: "center", fontWeight: "800", marginBottom: "12px" }}>
              <span>{scanSource === "offline" ? "Offline OCR" : "Online OCR"}</span>
              <span>{scanSource === "offline" ? `${scanProgress}%` : "Processing"}</span>
            </div>
            {scanSource === "offline" && (
              <div role="progressbar" aria-label="Offline OCR progress"
                aria-valuenow={scanProgress} aria-valuemin={0} aria-valuemax={100}
                style={{ height: "14px", background: "#FFFFFF",
                  border: "2px solid #111111", overflow: "hidden" }}>
                <div style={{ width: `${scanProgress}%`, height: "100%",
                  background: "#FF3385", transition: "width 0.3s ease" }} />
              </div>
            )}
            <p style={{ fontSize: "13px", fontWeight: "600", marginTop: "10px", marginBottom: 0 }}>
              {scanMessage}
            </p>
          </div>
        )}

        {!file && (
          <p
            style={{
              textAlign: "center",
              opacity: 0.65,
            }}
          >
            Upload a receipt to enable scanning.
          </p>
        )}

        {!online && (
          <p className="review-match" role="status">
            <CheckCircle2 size={18} />
            {OFFLINE_MESSAGE}
          </p>
        )}

        {error && (
          <p
            className="scanner-error"
            role="alert"
          >
            <AlertCircle size={18} />
            {error}
          </p>
        )}

        {/* CAMERA INPUT */}
        <input
          ref={cameraRef}
          type="file"
          accept="image/*"
          capture="environment"
          onChange={handleImage}
          disabled={scanning}
          hidden
        />

        {/* UPLOAD INPUT */}
        <input
          ref={uploadRef}
          type="file"
          accept="image/*"
          onChange={handleImage}
          disabled={scanning}
          hidden
        />

      </div>

      {/* OCR RESULTS */}
      {scanResult && (
        <div className="ocr-results">

          <div className="ocr-results-header">
            <div>
              <span className="section-label">
                OCR RESULTS
              </span>

              <h2>Review Your Receipt</h2>

              <p>
                Verify the items, taxes and
                final amount against your
                original receipt.
              </p>
            </div>

            <div className="ocr-success">
              <CheckCircle2 size={18} />
              {scanResult.source === "offline" || scanSource === "offline"
                ? "Offline Scan Complete"
                : "Online Scan Complete"}
            </div>
          </div>

          {/* OCR WARNING */}
          <div className="review-warning">
            <AlertTriangle size={20} />

            <p>
              OCR may misread amounts. Check
              every item, tax, discount and
              the printed grand total.
            </p>
          </div>

          {scanResult.validation?.needs_review && (
             <div className="review-warning" role="status">
               <AlertTriangle size={20} />
               <div>
                 <strong>Original OCR validation warnings</strong>
                 <p>{scanResult.validation.message}</p>
                 {(scanResult.validation.issues || []).map((issue, index) => (
                   <p key={index}>{issue}</p>
                 ))}
                 <p>Check flagged fields against the receipt. Current totals are recalculated below.</p>
               </div>
             </div>
           )}

           {/* FOOD ITEMS */}
          {reviewItems.length > 0 ? (
            <div className="review-items">

              {reviewItems.map((item, index) => (
                <div
                  className="review-item"
                  key={item.id}
                >

                  <div className="review-item-heading">
                    <span>Item {index + 1}</span>

                    <button
                      type="button"
                      className="review-delete"
                      onClick={() =>
                        removeItem(item.id)
                      }
                      aria-label={`Remove item ${index + 1}`}
                    >
                      <Trash2 size={17} />
                    </button>
                  </div>

                  <div className="review-item-fields">

                    <label className="review-name-field">
                      Food name

                      <input
                        type="text"
                        value={item.name}
                        onChange={(event) =>
                          updateItem(
                            item.id,
                            "name",
                            event.target.value
                          )
                        }
                        placeholder="Food item"
                      />
                    </label>

                    <label>
                      Quantity

                      <input
                        type="number"
                        min="1"
                        step="1"
                        value={item.quantity}
                        onChange={(event) =>
                          updateItem(
                            item.id,
                            "quantity",
                            event.target.value
                          )
                        }
                      />
                    </label>

                    <label>
                      Line total (₹)

                      <input
                        type="text"
                        inputMode="decimal"
                        value={item.total_price}
                        onChange={(event) =>
                          updateItem(
                            item.id,
                            "total_price",
                            event.target.value
                          )
                        }
                        placeholder="0.00"
                      />
                    </label>

                  </div>

                  {item.needs_review && (
                    <p className="review-item-alert">
                      <AlertTriangle size={15} />

                      OCR flagged this item.

                      {item.raw_price &&
                        ` Raw reading: ${item.raw_price}`}
                    </p>
                  )}

                  {itemProblems[index].length > 0 && (
                    <p className="review-item-alert">
                      <AlertCircle size={15} />

                      {itemProblems[index].join(" ")}
                    </p>
                  )}

                </div>
              ))}

            </div>
          ) : (
            <div className="ocr-empty">
              <AlertCircle size={24} />

              <h3>No food items detected</h3>

              <p>
                Add the items manually below.
              </p>
            </div>
          )}

          {/* ADD FOOD ITEM */}
          <button
            type="button"
            className="review-add-button"
            onClick={addItem}
          >
            <Plus size={18} />
            Add Food Item
          </button>

          {/* RECEIPT SUMMARY */}
          <div className="review-summary">

            <h3>Receipt Summary</h3>

            <div className="review-summary-row">
              <span>
                Calculated food subtotal
              </span>

              <strong>
                {money(foodSubtotal)}
              </strong>
            </div>

            {/* PRINTED SUBTOTAL */}
            <label className="review-subtotal-field">
              Printed food subtotal (₹)

              <input
                type="text"
                inputMode="decimal"
                value={expectedSubtotal}
                onChange={(event) => {
                  setExpectedSubtotal(
                    event.target.value
                  );

                  invalidateConfirmation();
                }}
                placeholder="Enter printed subtotal"
              />
            </label>

            {scanResult.summary
              ?.subtotal_needs_review && (
              <p className="review-item-alert">
                <AlertTriangle size={15} />
                The printed subtotal was unreadable.
                Verify the value manually.
              </p>
            )}

            <p
              className={
                subtotalMatches
                  ? "review-match"
                  : "review-mismatch"
              }
            >
              {subtotalMatches ? (
                <CheckCircle2 size={18} />
              ) : (
                <AlertTriangle size={18} />
              )}

              {subtotalMatches
                ? "Food subtotal matches."
                : "Food subtotal needs verification."}
            </p>

            {/* TAXES AND ADJUSTMENTS */}
            <h3 style={{ marginTop: "28px" }}>
              Taxes & Adjustments
            </h3>

            <div className="review-tax-grid">
              {CHARGES.map(({ key, label }) => (
                <label
                  className="review-tax-field"
                  key={key}
                >
                  {label} (₹)

                  <input
                    type="text"
                    inputMode={
                      key === "round_off"
                        ? "text"
                        : "decimal"
                    }
                    value={charges[key]}
                    onChange={(event) =>
                      updateCharge(
                        key,
                        event.target.value
                      )
                    }
                    placeholder="0.00"
                  />
                </label>
              ))}
            </div>

            {duplicateTax && (
               <p className="review-item-alert" role="alert">
                 Combined GST and component GST are both nonzero. Verify the receipt and remove duplicate tax before continuing.
               </p>
             )}
             {CHARGES.filter(({key}) => scanResult.summary?.[`${key}_needs_review`] ||
               (key === "round_off" && scanResult.summary?.rounding_adjustment_needs_review)).map(({key,label}) => (
               <p className="review-item-alert" key={key}><AlertTriangle size={15} /> Verify {label} against the original receipt.</p>
             ))}
             <p className="review-small-note">
               Discounts are subtracted.
              Rounding adjustments may be
              positive or negative. Verify
              unreadable taxes or charges
              against the receipt.
            </p>

            <div className="review-summary-row">
              <span>Total taxes</span>
              <strong>{money(taxes)}</strong>
            </div>

            <div className="review-summary-row">
              <span>Service charge</span>
              <strong>{money(serviceCharge)}</strong>
            </div>

            <div className="review-summary-row">
              <span>Discount</span>
              <strong>-{money(discount)}</strong>
            </div>

            <div className="review-summary-row">
              <span>Rounding adjustment</span>
              <strong>{money(roundOff)}</strong>
            </div>

            {/* CALCULATED GRAND TOTAL */}
            <div className="review-summary-row review-grand-total">
              <span>
                Calculated grand total
              </span>

              <strong>
                {allItemsValid &&
                chargesValid &&
                calculatedTotal >= 0
                  ? money(calculatedTotal)
                  : "—"}
              </strong>
            </div>

            {corrections.map((correction, index) => {
               const accepted = toPaise(expectedTotal) === toPaise(correction.suggested);
               const applicable = allItemsValid && chargesValid && !duplicateTax && subtotalMatches &&
                 toPaise(correction.suggested) === calculatedTotal;
               return (
                 <div className="review-warning" key={index}>
                   <AlertTriangle size={20} />
                   <div>
                     <strong>{accepted ? "Suggested amount entered" : "Possible OCR error detected"}</strong>
                     <p>Original: {money(toPaise(correction.original))}</p>
                     <p>Suggested: {money(toPaise(correction.suggested))}</p>
                     <p>{correction.reason}</p>
                     <button type="button" className="review-add-button"
                       disabled={accepted || !applicable}
                       onClick={() => acceptCorrection(correction)}>
                       {accepted ? "Correction applied" : "Accept correction"}
                     </button>
                     {!applicable && <p>Review current items and charges before applying this suggestion.</p>}
                     <p>You can also edit the printed total manually below.</p>
                   </div>
                 </div>
               );
             })}

             {/* PRINTED GRAND TOTAL */}
            <label className="review-subtotal-field">
              Printed grand total (₹)

              <input
                type="text"
                inputMode="decimal"
                value={expectedTotal}
                onChange={(event) => {
                  setExpectedTotal(
                    event.target.value
                  );

                  invalidateConfirmation();
                }}
                placeholder="Enter final receipt amount"
              />
            </label>

            <p
              className={
                totalMatches
                  ? "review-match"
                  : "review-mismatch"
              }
            >
              {totalMatches ? (
                <CheckCircle2 size={18} />
              ) : (
                <AlertTriangle size={18} />
              )}

              {totalMatches
                ? "Grand total matches the receipt."
                : "Verify the grand total, taxes and adjustments."}
            </p>

            <p className="review-small-note">
              Item prices are line totals,
              not unit prices. The final
              amount includes taxes and
              adjustments.
            </p>

          </div>

          {/* CONFIRMATION */}
          <div className="review-confirm-section">

            <label className="review-checkbox">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => {
                  setConfirmed(
                    event.target.checked
                  );

                  setSaved(false);
                }}
              />

              <span>
                I have checked all food items,
                quantities, taxes, charges,
                discounts and the final amount
                against the original receipt.
              </span>
            </label>

            <button
              type="button"
              className="review-save-button"
              onClick={saveReviewedReceipt}
              disabled={!canConfirm}
            >
              <Save size={19} />
              Confirm Reviewed Receipt
            </button>

            {saved && (
              <div
                className="review-saved"
                role="status"
              >
                <CheckCircle2 size={20} />
                Receipt confirmed and saved.
                Opening Split Bill...
              </div>
            )}

            <p className="review-small-note">
              After confirmation, SplitMate will automatically open the Split Bill page.
            </p>

          </div>

          {/* RAW OCR TEXT */}
          <details className="ocr-raw-details">
            <summary>
              View Recognized Receipt Text
            </summary>

            <pre>
              {scanResult.raw_text ||
                "No text detected."}
            </pre>
          </details>

          {/* ALTERNATIVE OCR PRICE READINGS */}
          {scanResult.price_candidates?.length > 0 && (
            <details className="ocr-raw-details">
              <summary>
                View Alternative OCR Price Readings
              </summary>

              <pre>
                {JSON.stringify(
                  scanResult.price_candidates,
                  null,
                  2
                )}
              </pre>
            </details>
          )}

        </div>
      )}

      {/* SCANNING TIPS */}
      <div className="scanner-tips">
        <h3>Tips for Better Scanning</h3>

        <p>
          ✓ Place the receipt on a flat surface.
        </p>

        <p>
          ✓ Make sure the text is clearly visible.
        </p>

        <p>
          ✓ Avoid shadows and blurry photos.
        </p>

        <p>
          ✓ Capture the entire receipt.
        </p>
      </div>

    </div>
  );
}
