"use client";

import { useEffect, useRef } from "react";
import rough from "roughjs";
import type { VizSpec } from "@inkwell/core";

export function SketchViz({ viz, grounded }: { viz: VizSpec; grounded: boolean }) {
  const svgRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    if (viz.type === "metric_cards" || viz.type === "table" || viz.type === "comparison") {
      return;
    }

    const rc = rough.svg(svg);
    const ns = "http://www.w3.org/2000/svg";
    const addText = (x: number, y: number, text: string, anchor = "start", size = 12) => {
      const t = document.createElementNS(ns, "text");
      t.setAttribute("x", String(x));
      t.setAttribute("y", String(y));
      t.setAttribute("text-anchor", anchor);
      t.setAttribute("font-size", String(size));
      t.setAttribute("fill", "#18181b");
      t.textContent = text;
      svg.appendChild(t);
    };

    if (viz.type === "bar") {
      const maxVal = Math.max(...viz.items.map((i) => Math.abs(i.value)), 1);
      viz.items.slice(0, 8).forEach((item, idx) => {
        const y = 20 + idx * 34;
        const barW = Math.max(12, Math.round((Math.abs(item.value) / maxVal) * 260));
        svg.appendChild(
          rc.rectangle(160, y, barW, 22, {
            fill: "#93c5fd",
            fillStyle: "hachure",
            stroke: "#1d4ed8",
            roughness: 1.2
          })
        );
        addText(152, y + 16, item.label.slice(0, 22), "end", 12);
        addText(168 + barW, y + 16, `${item.value}${viz.unit ? ` ${viz.unit}` : ""}`, "start", 12);
      });
    } else if (viz.type === "flow") {
      const positions = new Map<string, { x: number; y: number }>();
      viz.nodes.slice(0, 8).forEach((n, idx) => {
        const col = idx % 3;
        const row = Math.floor(idx / 3);
        const x = 20 + col * 175;
        const y = 20 + row * 84;
        positions.set(n.id, { x: x + 70, y: y + 22 });
        svg.appendChild(
          rc.rectangle(x, y, 140, 44, {
            fill: "#eff6ff",
            fillStyle: "solid",
            stroke: "#1d4ed8",
            roughness: 1.3
          })
        );
        addText(x + 70, y + 26, n.label.slice(0, 18), "middle", 12);
      });
      viz.edges.forEach((e) => {
        const from = positions.get(e.from);
        const to = positions.get(e.to);
        if (!from || !to) return;
        svg.appendChild(rc.line(from.x, from.y, to.x, to.y, { stroke: "#4b5563", roughness: 1.1 }));
      });
    } else if (viz.type === "timeline") {
      svg.appendChild(rc.line(30, 85, 520, 85, { stroke: "#18181b", strokeWidth: 2 }));
      const count = Math.min(viz.events.length, 6);
      const step = count > 1 ? 450 / (count - 1) : 0;
      viz.events.slice(0, 6).forEach((ev, idx) => {
        const x = 50 + idx * step;
        svg.appendChild(rc.circle(x, 85, 12, { fill: "#1d4ed8", fillStyle: "solid", stroke: "#1d4ed8" }));
        addText(x, 64, ev.date.slice(0, 14), "middle", 11);
        addText(x, 114 + (idx % 2) * 18, ev.label.slice(0, 18), "middle", 11);
      });
    }
  }, [viz]);

  return (
    <figure className="card" style={{ marginTop: 12 }}>
      <figcaption style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
        <strong>{viz.title}</strong>
        <span className="muted" style={{ fontSize: "0.78rem" }}>
          {grounded ? "Numerically grounded in sources" : "Schematic"}
        </span>
      </figcaption>

      {(viz.type === "bar" || viz.type === "flow" || viz.type === "timeline") && (
        <svg
          ref={svgRef}
          viewBox="0 0 560 280"
          style={{ width: "100%", maxWidth: 560, height: "auto", display: "block" }}
          role="img"
          aria-label={viz.title}
        />
      )}

      {viz.type === "metric_cards" && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
          {viz.cards.map((c, i) => (
            <div key={i} className="card" style={{ background: "var(--surface-alt)" }}>
              <div className="muted">{c.label}</div>
              <div style={{ fontSize: "1.25rem", fontWeight: 700 }}>
                {c.value}
                {c.unit ? ` ${c.unit}` : ""}
              </div>
            </div>
          ))}
        </div>
      )}

      {(viz.type === "table" || viz.type === "comparison") && (
        <div style={{ overflowX: "auto" }} tabIndex={0} role="region" aria-label={viz.title}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.9rem" }}>
            <thead>
              <tr>
                {viz.type === "comparison" ? (
                  <>
                    <th style={{ textAlign: "left", padding: 6, borderBottom: "1px solid var(--border)" }}>Metric</th>
                    {viz.columns.map((col, i) => (
                      <th key={i} style={{ textAlign: "left", padding: 6, borderBottom: "1px solid var(--border)" }}>{col}</th>
                    ))}
                  </>
                ) : (
                  viz.headers.map((h, i) => (
                    <th key={i} style={{ textAlign: "left", padding: 6, borderBottom: "1px solid var(--border)" }}>{h}</th>
                  ))
                )}
              </tr>
            </thead>
            <tbody>
              {viz.type === "comparison"
                ? viz.rows.map((r, i) => (
                    <tr key={i}>
                      <td style={{ padding: 6, borderBottom: "1px solid var(--border)" }}>{r.metric}</td>
                      {r.values.map((v, j) => (
                        <td key={j} style={{ padding: 6, borderBottom: "1px solid var(--border)" }}>{String(v)}</td>
                      ))}
                    </tr>
                  ))
                : viz.rows.map((r, i) => (
                    <tr key={i}>
                      {r.map((cell, j) => (
                        <td key={j} style={{ padding: 6, borderBottom: "1px solid var(--border)" }}>{String(cell)}</td>
                      ))}
                    </tr>
                  ))}
            </tbody>
          </table>
        </div>
      )}
    </figure>
  );
}
