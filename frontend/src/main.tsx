import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { initApiBase } from "./api";
import { applyAppearance, loadAppearance } from "./theme";
import "./styles/base.css";
import "./styles/palettes.css";
import "./styles.css";
import "./styles/chat.css";

// After a rebuild, a page that is still open asks for files of the old build
// that no longer exist. Reload once to pick up the new build.
window.addEventListener("vite:preloadError", (event) => {
  try {
    const key = "study-copilot-reloaded-for-build";
    if (sessionStorage.getItem(key) === location.href) return;
    sessionStorage.setItem(key, location.href);
  } catch {
    return;
  }
  event.preventDefault();
  location.reload();
});

// Apply the saved colour mode before the first paint so there is no flash.
applyAppearance(loadAppearance());

// The desktop app tells the page which port its backend uses; render after.
void initApiBase().finally(() => {
  ReactDOM.createRoot(document.getElementById("root")!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
});
