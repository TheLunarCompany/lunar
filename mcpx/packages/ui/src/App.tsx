import { Toaster } from "@/components/ui/toaster";
import Pages from "@/pages/index.jsx";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ReactFlowProvider } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useEffect } from "react";
import "./App.css";
import { initMonaco } from "./monaco/init-monaco";
import { AuthProvider } from "@/contexts/AuthContext";
import { DevIndicators } from "@/components/DevIndicators";
import { TooltipProvider } from "@/components/ui/tooltip";
import { FeatureFlagsProvider } from "@/contexts/FeatureFlagsContext";
import { FeatureFlagOverridePanel } from "@/components/FeatureFlagOverridePanel";
import { PendoBootstrap } from "@/components/PendoBootstrap";
import { pausePollingWhenIdle } from "@/lib/idle-polling";

const queryClient = new QueryClient();
pausePollingWhenIdle();

function App() {
  useEffect(() => {
    initMonaco();
  }, []);

  return (
    <FeatureFlagsProvider>
      <AuthProvider>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <ReactFlowProvider>
              <PendoBootstrap />
              <Pages />
              <Toaster />
              <DevIndicators />
              <FeatureFlagOverridePanel />
            </ReactFlowProvider>
          </TooltipProvider>
        </QueryClientProvider>
      </AuthProvider>
    </FeatureFlagsProvider>
  );
}

export default App;
