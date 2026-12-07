import { session, type App, type Session, type WebContents } from "electron";

export function installDesktopPermissions(
  app: Pick<App, "on">,
  mainRenderer: () => WebContents | undefined,
  devServerUrl?: string,
  defaultSession = session.defaultSession,
): void {
  const configured = new WeakSet<Session>();
  const developmentOrigin = devServerUrl ? new URL(devServerUrl).origin : undefined;
  function configure(browserSession: Session) {
    if (configured.has(browserSession)) return;
    configured.add(browserSession);

    // The shell uses navigator.clipboard.writeText for its copy controls.
    function allows(
      contents: WebContents | null,
      permission: string,
      isMainFrame: boolean,
      requestingUrl?: string,
    ) {
      if (
        browserSession !== defaultSession ||
        !contents ||
        contents !== mainRenderer() ||
        !isMainFrame ||
        permission !== "clipboard-sanitized-write" ||
        !requestingUrl
      )
        return false;

      const target = URL.parse(requestingUrl);
      if (!target) return false;
      return developmentOrigin
        ? target.origin === developmentOrigin
        : target.protocol === "app:" && target.host === "bundle";
    }

    browserSession.setPermissionCheckHandler((contents, permission, origin, details) =>
      allows(contents, permission, details.isMainFrame, details.requestingUrl ?? origin),
    );
    browserSession.setPermissionRequestHandler((contents, permission, reply, details) =>
      reply(allows(contents, permission, details.isMainFrame, details.requestingUrl)),
    );
    browserSession.setDevicePermissionHandler(() => false);
    browserSession.setDisplayMediaRequestHandler((_request, reply) => reply(null));
  }

  configure(defaultSession);
  app.on("web-contents-created", (_event, contents) => configure(contents.session));
}
