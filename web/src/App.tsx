import { useState, useEffect } from "react";
import { Routes, Route, Navigate, useLocation } from "react-router-dom";
import { useAuth } from "./context/AuthContext";
import { AppShell } from "./components/layout/AppShell";
import { LoginPage } from "./components/auth/LoginPage";
import { RegisterPage } from "./components/auth/RegisterPage";
import { DashboardPage } from "./pages/DashboardPage";
import { TaskLinkPage } from "./pages/TaskLinkPage";
import { CalendarPage } from "./pages/CalendarPage";
import { PlanningPage } from "./pages/PlanningPage";
import { DailyPage } from "./pages/DailyPage";
import { NotesPage } from "./pages/NotesPage";
import { MeditationPage } from "./pages/MeditationPage";
import { MatrixPage } from "./pages/MatrixPage";
import { CategoriesPage } from "./pages/CategoriesPage";
import { ContextsPage } from "./pages/ContextsPage";
import { SettingsPage } from "./pages/SettingsPage";
import { BrainstormingPage } from "./pages/BrainstormingPage";
import { GtdGuidePage } from "./pages/GtdGuidePage";
import { TaskAgentPage } from "./pages/TaskAgentPage";
import { WikiPage } from "./pages/WikiPage";
import { ReflectionPage } from "./pages/ReflectionPage";
import { AdminPage } from "./pages/AdminPage";
import { ProfilePage } from "./pages/ProfilePage";
import { AudioPage } from "./pages/AudioPage";
import { StatsPage } from "./pages/StatsPage";
import { MigrationPage } from "./pages/MigrationPage";
import { TaskSuggestionsPage } from "./pages/TaskSuggestionsPage";
import { SourcePage } from "./pages/SourcePage";
import { BootScreen } from "./components/common/BootScreen";

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const location = useLocation();
  const { isAuthenticated, isLoading } = useAuth();
  if (isLoading) return <BootScreen label="Anmeldung wird geprüft …" />;
  if (!isAuthenticated)
    return <Navigate to="/login" replace state={{ from: location.pathname + location.search }} />;
  return <>{children}</>;
}

function AdminRoute({ children }: { children: React.ReactNode }) {
  const { user, isLoading } = useAuth();
  if (isLoading) return <BootScreen label="Berechtigung wird geprüft …" />;
  if (!user?.isAdmin) return <Navigate to="/" replace />;
  return <>{children}</>;
}

function MigrationGate({ children }: { children: React.ReactNode }) {
  const [checking, setChecking] = useState(true);
  const [migrationRequired, setMigrationRequired] = useState(false);

  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json())
      .then((d) => setMigrationRequired(d.migrationRequired === true))
      .catch(() => setMigrationRequired(false))
      .finally(() => setChecking(false));
  }, []);

  if (checking) return <BootScreen label="App wird geladen …" />;
  if (migrationRequired) return <MigrationPage />;
  return <>{children}</>;
}

export default function App() {
  return (
    <MigrationGate>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/register" element={<RegisterPage />} />
        <Route
          path="/"
          element={
            <ProtectedRoute>
              <AppShell />
            </ProtectedRoute>
          }
        >
          <Route index element={<DashboardPage />} />
          <Route path="t/:slug" element={<TaskLinkPage />} />
          <Route path="daily" element={<DailyPage />} />
          <Route path="notes" element={<NotesPage />} />
          <Route path="meditation" element={<MeditationPage />} />
          <Route path="calendar" element={<CalendarPage />} />
          <Route path="plan" element={<PlanningPage />} />
          <Route path="matrix" element={<MatrixPage />} />
          <Route path="categories" element={<CategoriesPage />} />
          <Route path="contexts" element={<ContextsPage />} />
          <Route path="brainstorming" element={<BrainstormingPage />} />
          <Route path="task-suggestions" element={<TaskSuggestionsPage />} />
          <Route path="source" element={<SourcePage />} />
          <Route path="gtd" element={<GtdGuidePage />} />
          <Route path="agent" element={<TaskAgentPage />} />
          <Route path="wiki" element={<WikiPage />} />
          <Route path="reflection" element={<ReflectionPage />} />
          <Route path="profile" element={<ProfilePage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="audio" element={<AudioPage />} />
          <Route path="stats" element={<StatsPage />} />
          <Route
            path="admin"
            element={
              <AdminRoute>
                <AdminPage />
              </AdminRoute>
            }
          />
        </Route>
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </MigrationGate>
  );
}
