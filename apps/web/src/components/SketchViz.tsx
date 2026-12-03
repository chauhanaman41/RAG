"use client";

import { useEffect, useRef } from "react";
import rough from "roughjs";
import type { VizSpec } from "@inkwell/core";

export function SketchViz({ viz, grounded }: { viz: VizSpec; grounded: boolean }) {
  const svgRef = useRef<SVGSVGElement | null>(null);

  const svgHeight =
    viz.type === "bar"
      ? Math.max(120, 28 + Math.min(viz.items.length, 10) * 34)
      : viz.type === "flow"
        ? Math.max(150, 32 + Math.ceil(Math.min(viz.nodes.length, 10) / 3) * 84)
        : 240;

  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return;
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    if (viz.type === "table") {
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
      t.setAttribute("fill", "#111827");
      t.textContent = text;
      svg.appendChild(t);
    };

    if (viz.type === "bar") {
      const items = viz.items.slice(0, 10);
      const maxVal = Math.max(...items.map((i) => Math.abs(i.value)), 1);
      items.forEach((item, idx) => {
        const y = 20 + idx * 34;
        const barW = Math.max(12, Math.round((Math.abs(item.value) / maxVal) * 260));
        svg.appendChild(
          rc.rectangle(165, y, barW, 22, {
            fill: "#93c5fd",
            fillStyle: "hachure",
            stroke: "#1d4ed8",
            roughness: 1.2
          })
        );
        addText(157, y + 16, item.label.slice(0, 22), "end", 12);
        addText(173 + barW, y + 16, `${item.value}${viz.unit ? ` ${viz.unit}` : ""}`, "start", 12);
      });
    } else if (viz.type === "line") {
      const items = viz.items.slice(0, 10);
      const left = 64;
      const right = 520;
      const top = 30;
      const bottom = 185;
      const vals = items.map((i) => i.value);
      const minVal = Math.min(0, ...vals);
      const maxVal = Math.max(...vals);
      const span = maxVal === minVal ? 1 : maxVal - minVal;

      svg.appendChild(rc.line(left, top, left, bottom, { stroke: "#4b5563", strokeWidth: 1.5, roughness: 1 }));
      svg.appendChild(rc.line(left, bottom, right, bottom, { stroke: "#4b5563", strokeWidth: 1.5, roughness: 1 }));
      addText(left - 8, top + 6, `${maxVal}${viz.unit ? ` ${viz.unit}` : ""}`, "end", 10);
      addText(left - 8, bottom + 4, String(minVal), "end", 10);

      const pts = items.map((item, idx) => {
        const x = items.length > 1 ? left + (idx / (items.length - 1)) * (right - left) : (left + right) / 2;
        const y = bottom - ((item.value - minVal) / span) * (bottom - top);
        return { x, y, label: item.label, value: item.value };
      });

      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        svg.appendChild(rc.line(a.x, a.y, b.x, b.y, { stroke: "#1d4ed8", strokeWidth: 2.2, roughness: 1.1 }));
      }
      pts.forEach((pt, idx) => {
        svg.appendChild(rc.circle(pt.x, pt.y, 10, { fill: "#2563eb", fillStyle: "solid", stroke: "#1e40af" }));
        addText(pt.x, Math.max(14, pt.y - 10), String(pt.value), "middle", 11);
        const yOffset = idx % 2 === 0 ? 18 : 32;
        addText(pt.x, bottom + yOffset, pt.label.slice(0, 14), "middle", 10);
      });
    } else if (viz.type === "flow") {
      const nodes = viz.nodes.slice(0, 10);
      const positions = new Map<string, { x: number; y: number }>();
      nodes.forEach((n, idx) => {
        const col = idx % 3;
        const row = Math.floor(idx / 3);
        const x = 16 + col * 182;
        const y = 18 + row * 84;
        positions.set(n.id, { x: x + 76, y: y + 22 });
      });

      // Draw edges before boxes so box fills stay crisp behind labels
      viz.edges.forEach((e) => {
        const from = positions.get(e.from);
        const to = positions.get(e.to);
        if (!from || !to) return;
        svg.appendChild(rc.line(from.x, from.y, to.x, to.y, { stroke: "#4b5563", strokeWidth: 1.5, roughness: 1.1 }));
        if (e.label) {
          addText((from.x + to.x) / 2, (from.y + to.y) / 2 - 4, e.label.slice(0, 16), "middle", 10);
        }
      });

      nodes.forEach((n, idx) => {
        const col = idx % 3;
        const row = Math.floor(idx / 3);
        const x = 16 + col * 182;
        const y = 18 + row * 84;
        svg.appendChild(
          rc.rectangle(x, y, 152, 44, {
            fill: "#eff6ff",
            fillStyle: "solid",
            stroke: "#1d4ed8",
            roughness: 1.2
          })
        );
        addText(x + 76, y + 26, n.label.slice(0, 20), "middle", 11);
      });
    }
  }, [viz]);

  return (
    <figure className="card" style={{ marginTop: 12 }}>
      <figcaption style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
        <strong>{viz.title}</strong>
        <span className="muted" style={{ fontSize: "0.78rem" }}>
          {grounded ? "Verified from cited pages" : "Schematic"}
        </span>
      </figcaption>

      {(viz.type === "bar" || viz.type === "line" || viz.type === "flow") && (
        <svg
          ref={svgRef}
          viewBox={`0 0 560 ${svgHeight}`}
          style={{ width: "100%", maxWidth: 560, height: "auto", display: "block" }}
          role="img"
          aria-label={viz.title}
        />
      )}

      {viz.type === "table" && (
        <div style={{ overflowX: "auto" }} tabIndex={0} role="region" aria-label={viz.title}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "0.9rem" }}>
            <thead>
              <tr>
                {viz.headers.map((h, i) => (
                  <th key={i} style={{ textAlign: "left", padding: 6, borderBottom: "1px solid var(--border)" }}>
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {viz.rows.map((r, i) => (
                <tr key={i}>
                  {r.map((cell, j) => (
                    <td key={j} style={{ padding: 6, borderBottom: "1px solid var(--border)" }}>
                      {String(cell)}
                    </td>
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
