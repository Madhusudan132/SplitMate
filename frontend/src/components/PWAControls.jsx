import { useLocation } from "react-router-dom";
import { useEffect, useState } from "react";
import { useRegisterSW } from "virtual:pwa-register/react";

import {
  Download,
  WifiOff,
  RefreshCw,
  CheckCircle2,
  Smartphone,
  X,
} from "lucide-react";

import "./pwa.css";

function isStandalone() {
  return (
    window.matchMedia(
      "(display-mode: standalone)"
    ).matches ||
    window.navigator.standalone === true
  );
}

function isIOSDevice() {
  return (
    /iPad|iPhone|iPod/.test(
      navigator.userAgent
    ) ||
    (
      navigator.platform === "MacIntel" &&
      navigator.maxTouchPoints > 1
    )
  );
}

export default function PWAControls() {
  const [online, setOnline] = useState(
    navigator.onLine
  );

  const [installPrompt, setInstallPrompt] =
    useState(null);

  const [installed, setInstalled] =
    useState(isStandalone);

  const [showIOSHelp, setShowIOSHelp] =
    useState(false);

  const [installing, setInstalling] =
    useState(false);

  const [updating, setUpdating] =
    useState(false);

  const [error, setError] = useState("");

  const iosDevice = isIOSDevice();

  const location = useLocation();
const isHomePage = location.pathname === "/";

  // Service worker registration
  const {
    offlineReady: [
      offlineReady,
      setOfflineReady,
    ],

    needRefresh: [
      needRefresh,
      setNeedRefresh,
    ],

    updateServiceWorker,
  } = useRegisterSW({
    immediate: true,

    onRegisteredSW(swUrl) {
      console.log(
        "SplitMate service worker registered:",
        swUrl
      );
    },

    onRegisterError(error) {
      console.error(
        "SplitMate PWA registration failed:",
        error
      );
    },
  });

  // Monitor browser connectivity
  useEffect(() => {
    function handleOnline() {
      setOnline(true);
    }

    function handleOffline() {
      setOnline(false);
    }

    window.addEventListener(
      "online",
      handleOnline
    );

    window.addEventListener(
      "offline",
      handleOffline
    );

    return () => {
      window.removeEventListener(
        "online",
        handleOnline
      );

      window.removeEventListener(
        "offline",
        handleOffline
      );
    };
  }, []);

  // Handle installation availability
  useEffect(() => {
    const displayMode = window.matchMedia(
      "(display-mode: standalone)"
    );

    function handleInstallPrompt(event) {
      event.preventDefault();
      setInstallPrompt(event);
    }

    function handleInstalled() {
      setInstalled(true);
      setInstallPrompt(null);
      setShowIOSHelp(false);
    }

    function handleDisplayMode() {
      setInstalled(isStandalone());
    }

    window.addEventListener(
      "beforeinstallprompt",
      handleInstallPrompt
    );

    window.addEventListener(
      "appinstalled",
      handleInstalled
    );

    displayMode.addEventListener(
      "change",
      handleDisplayMode
    );

    return () => {
      window.removeEventListener(
        "beforeinstallprompt",
        handleInstallPrompt
      );

      window.removeEventListener(
        "appinstalled",
        handleInstalled
      );

      displayMode.removeEventListener(
        "change",
        handleDisplayMode
      );
    };
  }, []);

  // Install SplitMate
  async function installApp() {
    setError("");

    if (installed || installing) return;

if (!installPrompt) {
  setShowIOSHelp(true);
  return;
}

    setInstalling(true);

    try {
      await installPrompt.prompt();

      const result =
        await installPrompt.userChoice;

      if (result.outcome === "accepted") {
        console.log(
          "SplitMate installation accepted."
        );
      }
    } catch (error) {
      console.error(error);

      setError(
        "Installation could not be started. Try using your browser's installation menu."
      );
    } finally {
      setInstallPrompt(null);
      setInstalling(false);
    }
  }

  // Activate a new application version
  async function updateApp() {
    if (updating) return;

    const confirmed = window.confirm(
      "Updating SplitMate will reload the application. Finish or save your current bill before continuing. Update now?"
    );

    if (!confirmed) return;

    setUpdating(true);
    setError("");

    try {
      await updateServiceWorker(true);
    } catch (error) {
      console.error(error);

      setError(
        "Unable to update SplitMate. Please try again."
      );
    } finally {
      setUpdating(false);
    }
  }

const canInstall = !installed && isHomePage;

  const hasControls =
    !online ||
    needRefresh ||
    offlineReady ||
    canInstall ||
    showIOSHelp ||
    error;

  if (!hasControls) return null;

  return (
    <section
      className="pwa-controls"
      aria-label="Application controls"
    >
      {/* OFFLINE WARNING */}
      {!online && (
        <div
          className="pwa-notice pwa-offline"
          role="status"
        >
          <WifiOff size={22} />

          <div className="pwa-notice-content">
            <strong>You're offline</strong>

            <p>
              You can continue splitting an
              available bill. Receipt scanning
              and online bill history require
              an internet connection.
            </p>
          </div>
        </div>
      )}

      {/* UPDATE AVAILABLE */}
      {needRefresh && (
        <div
          className="pwa-notice pwa-update"
          role="status"
        >
          <RefreshCw size={22} />

          <div className="pwa-notice-content">
            <strong>Update available</strong>

            <p>
              A new version of SplitMate is
              ready to install.
            </p>

            <div className="pwa-actions">
              <button
                type="button"
                className="pwa-button"
                disabled={updating}
                onClick={updateApp}
              >
                <RefreshCw size={16} />

                {updating
                  ? "Updating..."
                  : "Update Now"}
              </button>

              <button
                type="button"
                className="pwa-button pwa-secondary"
                onClick={() =>
                  setNeedRefresh(false)
                }
                disabled={updating}
              >
                Later
              </button>
            </div>
          </div>
        </div>
      )}

      {/* OFFLINE READY */}
      {offlineReady && (
        <div
          className="pwa-notice pwa-ready"
          role="status"
        >
          <CheckCircle2 size={22} />

          <div className="pwa-notice-content">
            <strong>Offline ready</strong>

            <p>
              SplitMate's application files
              are cached on this device.
            </p>
          </div>

          <button
            type="button"
            className="pwa-close"
            aria-label="Dismiss offline notification"
            onClick={() =>
              setOfflineReady(false)
            }
          >
            <X size={18} />
          </button>
        </div>
      )}

      {/* INSTALL APPLICATION */}
      {canInstall && !showIOSHelp && (
        <div className="pwa-notice pwa-install">
          <Smartphone size={22} />

          <div className="pwa-notice-content">
            <strong>Install SplitMate</strong>

            <p>
              Add SplitMate to your home
              screen for quick access.
            </p>
          </div>

          <button
            type="button"
            className="pwa-button"
            disabled={installing}
            onClick={installApp}
          >
            <Download size={17} />

            {installing
              ? "Installing..."
              : "Install"}
          </button>
        </div>
      )}

      {/* APPLICATION INSTALLATION GUIDE */}
{showIOSHelp && !installed && isHomePage && (  <div className="pwa-notice pwa-install">
    <Smartphone size={22} />

    <div className="pwa-notice-content">
      <strong>Install SplitMate</strong>

      {iosDevice ? (
        <ol className="pwa-instructions">
          <li>Open SplitMate in Safari.</li>
          <li>Tap the Share button.</li>
          <li>Select Add to Home Screen.</li>
          <li>Enable Open as Web App if available.</li>
          <li>Tap Add.</li>
        </ol>
      ) : (
        <>
          <p>
            Install SplitMate directly from your browser.
          </p>

          <strong style={{ marginTop: "12px" }}>
            Android
          </strong>

          <ol className="pwa-instructions">
            <li>Open SplitMate in Google Chrome.</li>
            <li>Tap the three-dot menu.</li>
            <li>
              Select Install app or Add to Home screen.
            </li>
            <li>Confirm installation.</li>
          </ol>

          <strong style={{ marginTop: "12px" }}>
            Windows / Desktop
          </strong>

          <ol className="pwa-instructions">
            <li>Open SplitMate in Chrome or Edge.</li>
            <li>Open the browser menu.</li>
            <li>Look for the app installation option.</li>
            <li>Click Install if available.</li>
          </ol>

          <p>
            If installation is unavailable, try another
            supported browser or check whether SplitMate
            is already installed.
          </p>
        </>
      )}
    </div>

    <button
      type="button"
      className="pwa-close"
      aria-label="Close installation instructions"
      onClick={() => setShowIOSHelp(false)}
    >
      <X size={18} />
    </button>
  </div>
)}

      {/* ERROR MESSAGE */}
      {error && (
        <div
          className="pwa-notice pwa-offline"
          role="alert"
        >
          <div className="pwa-notice-content">
            <strong>{error}</strong>
          </div>

          <button
            type="button"
            className="pwa-close"
            aria-label="Dismiss error"
            onClick={() => setError("")}
          >
            <X size={18} />
          </button>
        </div>
      )}
    </section>
  );
}
