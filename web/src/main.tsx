import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AuthProvider } from "./context/AuthContext";
import { NotifyProvider } from "./context/NotifyContext";
import { ThemeContextProvider } from "./context/ThemeContext";
import { ModalStackProvider } from "./components/tasks/ModalStackProvider";
import { PomodoroProvider } from "./pomodoro/PomodoroContext";
import { ModalStackRenderer } from "./components/tasks/ModalStackRenderer";
import { ActivityProvider } from "./context/ActivityContext";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { UpdateAvailableDialog } from "./components/UpdateAvailableDialog";
import App from "./App";
import "./index.css";

let touchStartY = 0;
document.addEventListener(
  "touchstart",
  (e) => {
    touchStartY = e.touches[0].clientY;
  },
  { passive: true }
);
document.addEventListener(
  "touchmove",
  (e) => {
    if (window.scrollY === 0 && e.touches[0].clientY > touchStartY) {
      e.preventDefault();
    }
  },
  { passive: false }
);

const queryClient = new QueryClient();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <BrowserRouter>
      <QueryClientProvider client={queryClient}>
        <ThemeContextProvider>
          <AuthProvider>
            <NotifyProvider>
              <ErrorBoundary>
                <ActivityProvider>
                  <PomodoroProvider>
                    <ModalStackProvider>
                      <App />
                      <ModalStackRenderer />
                      <UpdateAvailableDialog />
                    </ModalStackProvider>
                  </PomodoroProvider>
                </ActivityProvider>
              </ErrorBoundary>
            </NotifyProvider>
          </AuthProvider>
        </ThemeContextProvider>
      </QueryClientProvider>
    </BrowserRouter>
  </React.StrictMode>
);
