import { useEffect, useState } from "react";
import type { ServerState } from "../useLiveFeed";

/** Shown until the first snapshot arrives: what step the connection is on, how long
 *  it's been, and (when it fails) why, so a slow start doesn't look like a dead page. */
export default function ConnectingCard({ connected, attempts, server }: {
  connected: boolean;
  attempts: number;
  server: ServerState;
}) {
  const [started] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, []);
  const secs = Math.floor((now - started) / 1000);

  let note: string | null = null;
  if (!connected && attempts > 0) {
    if (server === "starting") note = "The server is restarting. That usually takes under a minute.";
    else if (server === "down") note = "Can't reach the server right now. Trying again every few seconds.";
    else if (server === "up") note = "The server is up, but the live connection keeps dropping. A VPN or a strict firewall can cause this.";
  }

  const step1 = connected ? "done" : "now";
  const step2 = connected ? "now" : "todo";

  return (
    <div className="loading panel" role="status" aria-live="polite">
      <ol className="steps">
        <li className={step1}>
          Connect to the server
          {!connected && attempts > 0 && <span className="try"> · try {attempts + 1}</span>}
        </li>
        <li className={step2}>Get the first planes</li>
      </ol>
      {note && <p className="note">{note}</p>}
      {secs >= 60 && (
        <p className="note">Taking longer than usual. You can leave this tab open; the map fills in by itself.</p>
      )}
      <p className="elapsed">{secs} s</p>
    </div>
  );
}
