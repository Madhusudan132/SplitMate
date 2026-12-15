
const API_BASE = (
  import.meta.env.VITE_API_URL ||
  "http://127.0.0.1:8000"
).replace(/\/$/, "");

const GUEST_KEY = "splitmate_guest_token";
const REQUEST_TIMEOUT = 30000;

// ==========================================
// CUSTOM API ERROR
// ==========================================

export class ApiError extends Error {
  constructor(message, code = "API_ERROR", status = null) {
    super(message);

    this.name = "ApiError";
    this.code = code;
    this.status = status;
  }
}

// ==========================================
// GUEST TOKEN
// ==========================================

export function getGuestToken() {
  let token;

  try {
    token = localStorage.getItem(GUEST_KEY);
  } catch {
    throw new ApiError(
      "Browser storage is unavailable.",
      "STORAGE_ERROR"
    );
  }

  if (token && /^[a-f0-9]{64}$/.test(token)) {
    return token;
  }

  if (!window.crypto?.getRandomValues) {
    throw new ApiError(
      "Secure browser random generation is unavailable.",
      "CRYPTO_ERROR"
    );
  }

  const bytes = new Uint8Array(32);

  window.crypto.getRandomValues(bytes);

  token = Array.from(bytes)
    .map((byte) =>
      byte.toString(16).padStart(2, "0")
    )
    .join("");

  try {
    localStorage.setItem(GUEST_KEY, token);
  } catch {
    throw new ApiError(
      "Unable to save your guest session.",
      "STORAGE_ERROR"
    );
  }

  return token;
}

// ==========================================
// CONNECTIVITY
// ==========================================

export function isOnline() {
  return navigator.onLine !== false;
}

function ensureOnline() {
  if (!isOnline()) {
    throw new ApiError(
      "You're offline. Connect to the internet to access your saved bills.",
      "OFFLINE"
    );
  }
}

// ==========================================
// HTTP ERROR HANDLING
// ==========================================

function getHttpError(status, data) {
  const serverMessage =
    typeof data?.error === "string"
      ? data.error
      : typeof data?.detail === "string"
        ? data.detail
        : typeof data?.message === "string"
          ? data.message
          : "";

  switch (status) {
    case 400:
      return new ApiError(
        serverMessage || "Invalid request. Please check your details.",
        "BAD_REQUEST",
        status
      );

    case 401:
    case 403:
      return new ApiError(
        "You do not have permission to access this bill.",
        "ACCESS_DENIED",
        status
      );

    case 404:
      return new ApiError(
        "This bill or requested resource could not be found.",
        "NOT_FOUND",
        status
      );

    case 409:
      return new ApiError(
        serverMessage ||
          "The bill has changed. Refresh and try again.",
        "CONFLICT",
        status
      );

    case 429:
      return new ApiError(
        "Too many requests. Please wait and try again.",
        "RATE_LIMIT",
        status
      );

    default:
      if (status >= 500) {
        return new ApiError(
          "SplitMate server is temporarily unavailable. Please try again later.",
          "SERVER_ERROR",
          status
        );
      }

      return new ApiError(
        serverMessage || `Request failed (HTTP ${status}).`,
        "HTTP_ERROR",
        status
      );
  }
}

// ==========================================
// COMMON API REQUEST FUNCTION
// ==========================================

async function request(path, options = {}) {
  ensureOnline();

  const method = (options.method || "GET").toUpperCase();

  const isWriteRequest = !["GET", "HEAD"].includes(method);

  const guestToken = getGuestToken();

  const controller = new AbortController();

  let timedOut = false;

  const timeoutId = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, REQUEST_TIMEOUT);

  const uncertainWriteMessage =
    "The request may have reached the server. Check your bill history before trying again.";

  try {
    const response = await fetch(
      `${API_BASE}/api/history${path}`,
      {
        ...options,

        method,

        signal: controller.signal,

        cache: "no-store",

        headers: {
          "Content-Type": "application/json",
          "X-Guest-Token": guestToken,
          ...options.headers,
        },
      }
    );

    // Successful response without a body.
    if (response.status === 204) {
      return null;
    }

    const contentType =
      response.headers.get("content-type") || "";

    const responseText = await response.text();

    let data = null;

    const isJson =
      contentType.includes("application/json") ||
      contentType.includes("+json");

    if (responseText.trim() && isJson) {
      try {
        data = JSON.parse(responseText);
      } catch {
        if (response.ok) {
          throw new ApiError(
            isWriteRequest
              ? `Invalid server response. ${uncertainWriteMessage}`
              : "The server returned invalid data.",
            "INVALID_RESPONSE",
            response.status
          );
        }
      }
    }

    // Handle HTTP errors.
    if (!response.ok) {
      const error = getHttpError(
        response.status,
        data
      );

      if (isWriteRequest && response.status >= 500) {
        error.message += ` ${uncertainWriteMessage}`;
      }

      throw error;
    }

    // Allow successful empty DELETE responses.
    if (
      method === "DELETE" &&
      !responseText.trim()
    ) {
      return null;
    }

    // Other successful responses must contain JSON.
    if (!isJson || data === null) {
      throw new ApiError(
        isWriteRequest
          ? `Unexpected server response. ${uncertainWriteMessage}`
          : "The server returned an unexpected response.",
        "INVALID_RESPONSE",
        response.status
      );
    }

    // Handle application-level errors.
    if (data?.success === false) {
      throw new ApiError(
        typeof data.error === "string"
          ? data.error
          : typeof data.message === "string"
            ? data.message
            : "The request could not be completed.",
        "REQUEST_FAILED",
        response.status
      );
    }

    return data;

  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }

    // Request timeout.
    if (timedOut) {
      throw new ApiError(
        isWriteRequest
          ? `The request timed out. ${uncertainWriteMessage}`
          : "The request took too long. Please try again.",
        "TIMEOUT"
      );
    }

    // Connection lost during the request.
    if (!isOnline()) {
      throw new ApiError(
        isWriteRequest
          ? `Connection lost. ${uncertainWriteMessage}`
          : "You're offline. Reconnect to access your saved bills.",
        "OFFLINE"
      );
    }

    // Network, CORS or server connection failure.
    if (
      error instanceof TypeError ||
      error?.name === "AbortError"
    ) {
      throw new ApiError(
        isWriteRequest
          ? `Unable to complete the request. ${uncertainWriteMessage}`
          : "Unable to connect to the SplitMate server. Please try again.",
        "NETWORK_ERROR"
      );
    }

    throw new ApiError(
      isWriteRequest
        ? `Something went wrong. ${uncertainWriteMessage}`
        : "Something went wrong. Please try again.",
      "UNKNOWN_ERROR"
    );

  } finally {
    clearTimeout(timeoutId);
  }
}

// ==========================================
// BILL HISTORY API
// ==========================================

export const historyApi = {

  // ----------------------------------------
  // GET ALL SAVED BILLS
  // ----------------------------------------

  list() {
    return request("/bills/");
  },

  // ----------------------------------------
  // CREATE A NEW BILL
  // ----------------------------------------

  create(bill) {
    return request("/bills/", {
      method: "POST",
      body: JSON.stringify(bill),
    });
  },

  // ----------------------------------------
  // GET ONE SAVED BILL
  // ----------------------------------------

  get(id) {
    return request(
      `/bills/${encodeURIComponent(id)}/`
    );
  },

  // ----------------------------------------
  // RENAME A SAVED BILL
  // ----------------------------------------

  rename(id, title) {
    return request(
      `/bills/${encodeURIComponent(id)}/`,
      {
        method: "PATCH",

        body: JSON.stringify({
          title,
        }),
      }
    );
  },

  // ----------------------------------------
  // UPDATE PAYMENT STATUS
  // ----------------------------------------

  updatePayment(id, transferIndex, status) {
    const allowedStatuses = [
      "pending",
      "awaiting",
      "confirmed",
    ];

    if (!allowedStatuses.includes(status)) {
      throw new ApiError(
        "Invalid payment status.",
        "VALIDATION_ERROR"
      );
    }

    if (
      !Number.isInteger(transferIndex) ||
      transferIndex < 0
    ) {
      throw new ApiError(
        "Invalid transfer index.",
        "VALIDATION_ERROR"
      );
    }

    return request(
      `/bills/${encodeURIComponent(id)}/`,
      {
        method: "PATCH",

        body: JSON.stringify({
          transferIndex,
          status,
        }),
      }
    );
  },

  // ----------------------------------------
  // UPDATE RECIPIENT UPI IDS
  // ----------------------------------------

  updateUpiIds(id, upiIds) {
    if (
      !upiIds ||
      typeof upiIds !== "object" ||
      Array.isArray(upiIds)
    ) {
      throw new ApiError(
        "Invalid UPI details.",
        "VALIDATION_ERROR"
      );
    }

    const upiPattern =
      /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/;

    const cleaned = Object.create(null);

    for (const [friendId, value] of Object.entries(
      upiIds
    )) {
      if (typeof value !== "string") {
        throw new ApiError(
          "Invalid UPI ID.",
          "VALIDATION_ERROR"
        );
      }

      const upiId = value.trim();

      if (!upiId) {
        continue;
      }

      if (
        upiId.length > 120 ||
        !upiPattern.test(upiId)
      ) {
        throw new ApiError(
          `Invalid UPI ID for ${friendId}.`,
          "VALIDATION_ERROR"
        );
      }

      cleaned[friendId] = upiId;
    }

    return request(
      `/bills/${encodeURIComponent(id)}/`,
      {
        method: "PATCH",

        body: JSON.stringify({
          upiIds: cleaned,
        })
      }
    );
  },

  // ----------------------------------------
  // DELETE A SAVED BILL
  // ----------------------------------------

  delete(id) {
    return request(
      `/bills/${encodeURIComponent(id)}/`,
      {
        method: "DELETE",
      }
    );
  },
};
