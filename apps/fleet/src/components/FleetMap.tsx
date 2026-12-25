import { memo, useState } from "react";
import { MapContainer, TileLayer, Marker, Popup, ZoomControl } from "react-leaflet";
import "leaflet/dist/leaflet.css";
import { deviatedIcon, routeIcon } from "../constants/mapIcons";
import { env } from "../lib/env";
import { getMapTileConfig, type MapTileConfig } from "../lib/mapTiles";
import type { LatLon } from "../types";
import { MapResizer } from "./MapResizer";
import { AlertIcon, CheckIcon } from "./ui/Icon";

interface FleetMapProps {
  truckPosition: LatLon;
  isDeviated: boolean;
  vehicleLabel?: string;
}

/** Mapa Leaflet con marcador de posición y banner de alerta. */
export const FleetMap = memo(function FleetMap({ truckPosition, isDeviated, vehicleLabel }: FleetMapProps) {
  const [tileConfig, setTileConfig] = useState<MapTileConfig>(() => getMapTileConfig(env.CARTO_API_KEY));
  const label = vehicleLabel ?? (env.TRUCK_ID ? `Vehículo ${env.TRUCK_ID}` : "Vehículo en ruta");

  const handleTileError = () => {
    if (tileConfig.provider === "carto") {
      setTileConfig(getMapTileConfig());
    }
  };

  return (
    <div className="map-wrapper" role="region" aria-label="Mapa de seguimiento de flota">
      {isDeviated && (
        <div className="deviation-banner" role="alert">
          <AlertIcon className="icon--inline" /> Vehículo fuera de ruta
        </div>
      )}
      <MapContainer center={[38.5, -4.0]} zoom={7} zoomControl={false}>
        <MapResizer />
        <ZoomControl position="bottomright" />
        <TileLayer
          key={tileConfig.provider}
          attribution={tileConfig.attribution}
          url={tileConfig.url}
          maxZoom={tileConfig.maxZoom}
          eventHandlers={{ tileerror: handleTileError }}
        />
        <Marker position={truckPosition} icon={isDeviated ? deviatedIcon : routeIcon} alt={`Posición de ${label}`}>
          <Popup>
            <strong>{label}</strong>
            <br />
            {isDeviated ? (
              <><AlertIcon className="icon--inline" /> Desviado</>
            ) : (
              <><CheckIcon className="icon--inline" /> Trayecto Nominal</>
            )}
          </Popup>
        </Marker>
      </MapContainer>
    </div>
  );
});
