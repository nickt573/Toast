import { Component } from "react";
import { logError } from "./logger";

// A full page message with one way on
export function StopScreen({ title, children, action, onAction }) {
  return (
    <div className="t-stop">
      <img src="/burnt.png" alt="" draggable={false} />
      <div className="t-stop-title">{title}</div>
      <div className="t-stop-text">{children}</div>
      <button className="primary" onClick={onAction}>{action}</button>
    </div>
  );
}

export default class CrashScreen extends Component {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(e) { logError("crash", e); }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <StopScreen title="Something went wrong" action="Reload" onAction={() => window.location.reload()}>
        Toast ran into a problem on this page. Everything you saved is still here.
      </StopScreen>
    );
  }
}
