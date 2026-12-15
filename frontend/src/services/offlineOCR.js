
import { createWorker, OEM, PSM } from "tesseract.js";

import { preprocessReceipt } from "./imagePreprocessor.js";
import { parseReceipt } from "./receiptParser.js";
import { validateReceipt } from "./receiptValidator.js";

const MAX_FILE_SIZE = 10 * 1024 * 1024;

const OCR_TIMEOUT = 180000;

let scanInProgress = false;


// --------------------------------------------------
// 1. Resolve local OCR asset paths
// --------------------------------------------------

function getAssetPaths() {
  const base = new URL(
    import.meta.env.BASE_URL || "/",
    window.location.origin
  );

  const ocr = new URL("ocr/", base);

  return {
    workerPath: new URL(
      "worker.min.js",
      ocr
    ).href,

    corePath: new URL(
      "core/",
      ocr
    ).href,

    langPath: new URL(
      "lang/",
      ocr
    ).href,
  };
}


// --------------------------------------------------
// 2. Validate uploaded receipt image
// --------------------------------------------------

function validateImage(file) {
  if (!(file instanceof Blob) || file.size === 0) {
    throw new Error(
      "Please select a valid receipt image."
    );
  }

  if (file.size > MAX_FILE_SIZE) {
    throw new Error(
      "Receipt image must be smaller than 10 MB."
    );
  }

  if (
    file.type &&
    !file.type.startsWith("image/")
  ) {
    throw new Error(
      "Please select an image file."
    );
  }
}


// --------------------------------------------------
// 3. Map Tesseract progress to overall scan progress
// --------------------------------------------------

function mapProgress(message) {
  const progress = Math.max(
    0,
    Math.min(1, Number(message.progress) || 0)
  );

  switch (message.status) {
    case "loading tesseract core":
      return {
        progress: 15 + progress * 10,
        message: "Loading offline OCR engine...",
      };

    case "initializing tesseract":
      return {
        progress: 25 + progress * 10,
        message: "Initializing OCR engine...",
      };

    case "loading language traineddata":
      return {
        progress: 35 + progress * 10,
        message: "Loading English language model...",
      };

    case "initializing api":
      return {
        progress: 45 + progress * 5,
        message: "Preparing receipt recognition...",
      };

    case "recognizing text":
      return {
        progress: 50 + progress * 40,
        message: "Extracting receipt text...",
      };

    default:
      return {
        progress: 15,
        message: message.status || "Preparing OCR...",
      };
  }
}


// --------------------------------------------------
// 4. Offline receipt scanning
// --------------------------------------------------

export async function scanReceiptOffline(
  file,
  options = {}
) {
  validateImage(file);

  if (scanInProgress) {
    throw new Error(
      "A receipt scan is already in progress."
    );
  }

  scanInProgress = true;

  const startTime = performance.now();

  const onProgress =
    typeof options.onProgress === "function"
      ? options.onProgress
      : () => {};

  let worker = null;
  let timer = null;
  let cancelled = false;
  let lastProgress = 0;

  function reportProgress(progress, message) {
    if (cancelled) return;

    lastProgress = Math.max(
      lastProgress,
      Math.min(100, Math.round(progress))
    );

    onProgress({
      progress: lastProgress,
      message,
      source: "offline",
    });
  }

  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        cancelled = true;

        reject(
          new Error(
            "Offline scanning timed out. Try a smaller or clearer receipt image."
          )
        );
      }, OCR_TIMEOUT);
    });

    const scan = async () => {
      // --------------------------------------------
      // Image preprocessing
      // --------------------------------------------

      reportProgress(
        5,
        "Preparing receipt image..."
      );

      const processed = await preprocessReceipt(
        file,
        {
          maxDimension: 2400,
          minWidth: 1000,
          contrast: 1.35,
          grayscale: true,
          denoise: false,
        }
      );

      if (cancelled) {
        throw new Error("Scan cancelled.");
      }

      reportProgress(
        15,
        "Loading local OCR engine..."
      );


      // --------------------------------------------
      // Initialize Tesseract using local assets
      // --------------------------------------------

      let rejectWorkerError;

      const workerFailure = new Promise(
        (_, reject) => {
          rejectWorkerError = reject;
        }
      );

      const initialization = createWorker(
        "eng",
        OEM.LSTM_ONLY,
        {
          ...getAssetPaths(),

          gzip: true,

          workerBlobURL: false,

          legacyCore: false,
          legacyLang: false,

          logger: (message) => {
            const mapped = mapProgress(message);

            reportProgress(
              mapped.progress,
              mapped.message
            );
          },

          errorHandler: (error) => {
            rejectWorkerError(
              error instanceof Error
                ? error
                : new Error(String(error))
            );
          },
        }
      ).then(async (createdWorker) => {
        if (cancelled) {
          await createdWorker.terminate();

          throw new Error("Scan cancelled.");
        }

        worker = createdWorker;

        return createdWorker;
      });

      await Promise.race([
        initialization,
        workerFailure,
      ]);


      // --------------------------------------------
      // Configure receipt recognition
      // --------------------------------------------

      await worker.setParameters({
        tessedit_pageseg_mode: PSM.SINGLE_BLOCK,

        preserve_interword_spaces: "1",

        user_defined_dpi: "300",
      });

      if (cancelled) {
        throw new Error("Scan cancelled.");
      }


      // --------------------------------------------
      // Extract receipt text
      // --------------------------------------------

      reportProgress(
        50,
        "Recognizing receipt text..."
      );

      const recognitionStart = performance.now();

      const result = await worker.recognize(
        processed.blob
      );

      const recognitionTime = Math.round(
        performance.now() - recognitionStart
      );

      if (cancelled) {
        throw new Error("Scan cancelled.");
      }

      const rawText = String(
        result?.data?.text ?? ""
      ).trim();

      const confidence = Number(
        result?.data?.confidence ?? 0
      );

      if (!rawText) {
        throw new Error(
          "No readable text was found. Try a clearer receipt image."
        );
      }


      // --------------------------------------------
      // Parse extracted receipt text
      // --------------------------------------------

      reportProgress(
        92,
        "Identifying receipt items..."
      );



const { items, summary } =
  parseReceipt(rawText);


      // --------------------------------------------
      // Financial validation
      // --------------------------------------------

      reportProgress(
        96,
        "Validating receipt amounts..."
      );

      const validation = validateReceipt(
        items,
        summary
      );

      const elapsedTime = Math.round(
        performance.now() - startTime
      );

      reportProgress(
        100,
        "Offline scan completed."
      );


      // --------------------------------------------
      // Django-compatible response
      // --------------------------------------------

      return {
        success: true,

        source: "offline",

        items,

        summary,

        raw_text: rawText,

        validation,

        ocr: {
          engine: "tesseract.js",

          language: "eng",

          confidence:
            Number.isFinite(confidence)
              ? Number(confidence.toFixed(2))
              : null,

          preprocessing: {
            original_width:
              processed.originalWidth,

            original_height:
              processed.originalHeight,

            processed_width:
              processed.width,

            processed_height:
              processed.height,

            processing_time_ms:
              processed.processingTime,
          },

          recognition_time_ms:
            recognitionTime,

          elapsed_seconds:
            Number(
              (elapsedTime / 1000).toFixed(2)
            ),
        },
      };
    };

    return await Promise.race([
      scan(),
      timeout,
    ]);

  } catch (error) {
console.error("Offline OCR error:", {
  error,
  type: typeof error,
  message: error?.message,
  stack: error?.stack,
  progress: lastProgress,
});

    throw new Error(
      error instanceof Error
        ? error.message
        : "Offline receipt scanning failed."
    );

  } finally {
    cancelled = true;

    clearTimeout(timer);

    if (worker) {
      try {
        await worker.terminate();
      } catch (error) {
        console.warn(
          "OCR worker cleanup failed:",
          error
        );
      }
    }

    scanInProgress = false;
  }
}

export default scanReceiptOffline;
