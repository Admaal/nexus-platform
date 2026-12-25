import { useEffect } from "react";
import { useMap } from "react-leaflet";

/** Leaflet no recalcula bien el tamaño dentro de flex; observamos cambios del contenedor. */
export function MapResizer() {
  const map = useMap();

  useEffect(() => {
    const invalidate = () => map.invalidateSize();
    const raf = requestAnimationFrame(invalidate);
    const container = map.getContainer();
    const observer =
      typeof ResizeObserver !== "undefined" && container
        ? new ResizeObserver(invalidate)
        : null;
    if (observer && container) observer.observe(container);
    window.addEventListener("resize", invalidate);

    return () => {
      cancelAnimationFrame(raf);
      observer?.disconnect();
      window.removeEventListener("resize", invalidate);
    };
  }, [map]);

  return null;
}
