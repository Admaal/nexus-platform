import { memo } from "react";
import { FileIcon, TruckIcon } from "../ui/Icon";

const FEATURES = [
  {
    icon: (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      </svg>
    ),
    title: "Calidad Garantizada",
    desc: "Cada producto pasa por un control de calidad riguroso antes de llegar a tus manos.",
  },
  {
    icon: <TruckIcon strokeWidth={1.5} />,
    title: "Envío Rápido",
    desc: "Entrega en 24-48h. Seguimiento en tiempo real desde el momento de tu compra.",
  },
  {
    icon: <FileIcon strokeWidth={1.5} />,
    title: "Facturación Edge",
    desc: "Tu factura PDF se genera en el Edge y llega a tu correo en segundos, no minutos.",
  },
];

/** Los pasos reales de un pedido, tal como los registra el backend. */
const PAPER_STEPS = [
  { label: "Pedido recibido", event: "order.created" },
  { label: "Factura generada", event: "invoice.generated" },
  { label: "Email enviado", event: "email.sent" },
  { label: "Envío en marcha", event: "shipment.started" },
];

export const FeaturesSection = memo(function FeaturesSection() {
  return (
    <section className="section features" aria-labelledby="features-title">
      <div className="container features__grid">
        <div className="features__text">
          <h2 className="section__title" id="features-title">Pensado hasta el último detalle</h2>
          <ul className="features__rows">
            {FEATURES.map((f) => (
              <li key={f.title} className="feature-row">
                <h3 className="feature-row__title">
                  <span className="feature-row__icon">{f.icon}</span>
                  {f.title}
                </h3>
                <p className="feature-row__desc">{f.desc}</p>
              </li>
            ))}
          </ul>
        </div>

        <figure className="paperwork desk" aria-labelledby="paperwork-caption">
          <div className="paperwork__sheet stock">
            <div className="paperwork__head">
              <p className="paperwork__kind">Factura</p>
              <p className="paperwork__brand">Nexus</p>
            </div>
            <ol className="paperwork__steps">
              {PAPER_STEPS.map((step) => (
                <li key={step.event} className="paperwork__step">
                  <span>{step.label}</span>
                  <code className="fig">{step.event}</code>
                </li>
              ))}
            </ol>
            <p className="paperwork__pressed" aria-hidden="true">Completado</p>
          </div>
          <div className="paperwork__card stock" aria-hidden="true">
            <TruckIcon strokeWidth={1.5} />
            <span>Entrega en 24-48h</span>
          </div>
          <figcaption className="paperwork__caption" id="paperwork-caption">
            Los cuatro pasos de cada pedido, tal como aparecen en «Mis pedidos».
          </figcaption>
        </figure>
      </div>
    </section>
  );
});
