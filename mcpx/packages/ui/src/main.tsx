import ReactDOM from "react-dom/client";
import App from "@/App";
import "@/index.css";
import { loadRuntimeConfig } from "@/config/runtime-config";
import { RefusedConfig } from "@/components/RefusedConfig";
import { initToolkitUI } from "@mcpx/toolkit-ui";
import { enableMocks } from "@/mocks";

// Load runtime config and initialize app
async function initializeApp() {
  initToolkitUI();
  await enableMocks();
  const loaded = await loadRuntimeConfig();

  const rootElement = document.getElementById("root");
  if (!rootElement) {
    throw new Error("Root element not found");
  }

  const root = ReactDOM.createRoot(rootElement);
  root.render(
    loaded.kind === "ok" ? <App /> : <RefusedConfig refused={loaded} />,
  );
}

initializeApp().catch((error: unknown) => {
  console.error("MCPX UI failed to start", error);
});
