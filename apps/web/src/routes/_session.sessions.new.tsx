import { createFileRoute } from "@tanstack/react-router";
import { NewSessionPane } from "@/features/sessions/new-session/new-session-pane";

export const Route = createFileRoute("/_session/sessions/new")({ component: NewSessionPane });
