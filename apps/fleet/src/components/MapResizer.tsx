import { useEffect } from "react";
import { useMap } from "react-leaflet";

/** Leaflet no recalcula bien el tamaño dentro de flex; observamos cambios del contenedor. */
export function MapResizer() {
  const map = useMap();

  useEffect(() => {
    let rafId = 0;
    const scheduleInvalidate = () => {
      if (rafId !== 0) return;
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        map.invalidateSize();
      });
    };

    scheduleInvalidate();
    const container = map.getContainer();
    const observer =
      typeof ResizeObserver !== "undefined" && container
        ? new ResizeObserver(scheduleInvalidate)
        : null;
    if (observer && container) observer.observe(container);
    window.addEventListener("resize", scheduleInvalidate);

    return () => {
      if (rafId !== 0) cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener("resize", scheduleInvalidate);
    };
  }, [map]);

  return null;
}
