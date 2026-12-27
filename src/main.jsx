import React from "react";
import ReactDOM from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import App from "./App";
import CrashScreen, { StopScreen } from "./CrashScreen";
import { digitsOnly } from "./limits";
import { initMediaPaths } from "./mediaPaths";
import { IS_MOBILE } from "./platform";

// mediaSrc is called synchronously during render, so the app data dir must be
// cached before anything mounts
const ready = IS_MOBILE
  ? Promise.all([initMediaPaths(), import("./mobile").then((m) => m.initMobile())])
  : initMediaPaths();

digitsOnly();

const openData = async () => {
  // Only a clear no stops the app, since a broken call says nothing about the data
  try { return (await invoke("open_data")) !== false; } catch { return true; }
};

Promise.all([openData(), ready]).then(([isOpen]) => {
  ReactDOM.createRoot(document.getElementById("root")).render(
    <React.StrictMode>
      <CrashScreen>
        {isOpen ? <App /> : (
          <StopScreen title="Toast couldn't update your data" action="Try Again" onAction={() => window.location.reload()}>
            Nothing was changed. Your data is as it was before this version.
          </StopScreen>
        )}
      </CrashScreen>
    </React.StrictMode>,
  );
});
