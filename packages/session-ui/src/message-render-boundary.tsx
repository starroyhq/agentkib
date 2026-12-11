import { Component, type ReactNode } from "react";

export class MessageRenderBoundary extends Component<
  { children: ReactNode; errorContent: ReactNode },
  { failed: boolean }
> {
  state = { failed: false };

  // React reports the caught error through the renderer root, as it does for route boundaries.
  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    // Plaintext fallback for a failed message render.
    return this.state.failed ? this.props.errorContent : this.props.children;
  }
}
