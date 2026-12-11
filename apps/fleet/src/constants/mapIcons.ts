import L from "leaflet";

/** Marcadores del tema Coral, servidos desde el propio origen (CSP img-src 'self'). */
const PIN = {
  iconSize: [32, 46] as [number, number],
  iconAnchor: [16, 42] as [number, number],
  popupAnchor: [0, -38] as [number, number],
};

export const routeIcon = new L.Icon({ iconUrl: "/markers/vehiculo.svg", ...PIN });

export const deviatedIcon = new L.Icon({ iconUrl: "/markers/vehiculo-desviado.svg", ...PIN });
