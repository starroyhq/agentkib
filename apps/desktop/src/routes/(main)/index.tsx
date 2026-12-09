import { createFileRoute } from "@tanstack/react-router";
import { WorkbenchOverview } from "@/features/home/WorkbenchOverview";
import { useOptionalSessionHub } from "@/features/sessions/SessionHubContext";

function HomeRoute() {
  const hub = useOptionalSessionHub();
  return <WorkbenchOverview hub={hub ?? undefined} />;
}

export const Route = createFileRoute("/(main)/")({
  staticData: { appRoute: { kind: "global", page: "home" } },
  component: HomeRoute,
});
