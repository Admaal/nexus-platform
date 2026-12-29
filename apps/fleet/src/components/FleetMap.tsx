import { memo, useMemo, useRef, useState } from "react";
import { MapContainer, TileLayer, Marker, Popup, ZoomControl } from "react-leaflet";
import "leaflet/dist/leaflet.css";
import { deviatedIcon, routeIcon } from "../constants/mapIcons";
import { env } from "../lib/env";
import { getMapTileConfig, type MapTileConfig } from "../lib/mapTiles";
import type { LatLon } from "../types";
import { MapResizer } from "./MapResizer";
import { AlertIcon, CheckIcon } from "./ui/Icon";

const TILE_ERROR_THRESHOLD = 3;

interface FleetMapProps {
  truckPosition: LatLon;
  isDeviated: boolean;
  vehicleLabel?: string;
}

/** Mapa Leaflet con marcador de posición y banner de alerta. */
export const FleetMap = memo(function FleetMap({ truckPosition, isDeviated, vehicleLabel }: FleetMapProps) {
  const [tileConfig, setTileConfig] = useState<MapTileConfig>(() => getMapTileConfig(env.CARTO_API_KEY));
  const tileErrorsRef = useRef(0);
  const label = vehicleLabel ?? (env.TRUCK_ID ? `Vehículo ${env.TRUCK_ID}` : "Vehículo en ruta");

  const tileEventHandlers = useMemo(
    () => ({
      tileerror: () => {
        if (tileConfig.provider !== "carto") return;
        tileErrorsRef.current += 1;
        if (tileErrorsRef.current >= TILE_ERROR_THRESHOLD) {
          tileErrorsRef.current = 0;
          setTileConfig(getMapTileConfig());
        }
      },
    }),
    [tileConfig.provider],
  );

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
          eventHandlers={tileEventHandlers}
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
