import { Component, type RefObject } from "react";
import { captureHistoryScrollAnchor } from "./history-scroll-anchor";

type Props = {
  viewportRef: RefObject<HTMLElement | null>;
  scope: string;
  pageCount: number;
};

type Snapshot = { viewport: HTMLElement; restore: () => void };

/** Use the DOM immediately before a successful prepend, after any intervening scroll. */
export class HistoryPrependAnchor extends Component<Props> {
  getSnapshotBeforeUpdate(previous: Props): Snapshot | null {
    const { viewportRef, scope, pageCount } = this.props;
    const viewport = viewportRef.current;
    if (
      !viewport ||
      previous.scope !== scope ||
      previous.pageCount === 0 ||
      previous.pageCount >= pageCount
    )
      return null;
    return { viewport, restore: captureHistoryScrollAnchor(viewport) };
  }

  componentDidUpdate(_props: Props, _state: unknown, snapshot: Snapshot | null) {
    if (snapshot && this.props.viewportRef.current === snapshot.viewport) snapshot.restore();
  }

  render() {
    return null;
  }
}
