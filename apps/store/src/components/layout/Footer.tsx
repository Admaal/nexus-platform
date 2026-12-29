import { memo } from "react";
import { Link } from "react-router-dom";
import { WarningIcon } from "../ui/Icon";
import { NewsletterSection } from "../sections/NewsletterSection";

export const Footer = memo(function Footer() {
  return (
    <footer className="footer">
      <div className="container footer__inner">
        <div className="footer__colophon">
          <p className="footer__brand-name">Nexus</p>
          <p className="footer__brand-desc">
            Equipamiento premium para profesionales. Facturación instantánea, envío rápido, calidad sin compromisos.
          </p>
        </div>

        <NewsletterSection />

        <nav className="footer__nav" aria-label="Pie de página">
          <div className="footer__col">
            <h3 className="footer__col-title">Tienda</h3>
            <ul className="footer__links">
              <li><Link to="/#productos" className="footer__link">Catálogo</Link></li>
              <li><Link to="/#features" className="footer__link">Características</Link></li>
              <li><Link to="/#reviews" className="footer__link">Reseñas</Link></li>
            </ul>
          </div>
          <div className="footer__col">
            <h3 className="footer__col-title">Soporte</h3>
            <ul className="footer__links">
              <li><span className="footer__text">Centro de ayuda</span></li>
              <li><span className="footer__text">Envíos y devoluciones</span></li>
              <li><span className="footer__text">Contacto</span></li>
            </ul>
          </div>
          <div className="footer__col">
            <h3 className="footer__col-title">Legal</h3>
            <ul className="footer__links">
              <li><span className="footer__text">Privacidad</span></li>
              <li><span className="footer__text">Términos</span></li>
              <li><span className="footer__text">Cookies</span></li>
            </ul>
          </div>
        </nav>

        <div className="footer__disclaimer-wrap">
          <p className="footer__disclaimer">
            <WarningIcon className="icon--inline" /> <strong>Aviso Legal:</strong> Este es un proyecto de portfolio ficticio creado con fines demostrativos.
            Por favor, <strong>no introduzcas datos personales reales, correos electrónicos verdaderos ni contraseñas.</strong>{" "}
            Los datos introducidos quedan registrados en una base de datos de prueba y se borran a los 30 días.
          </p>
          <p className="footer__copyright">
            © {new Date().getFullYear()} Nexus Commerce. Todos los derechos reservados.
          </p>
        </div>
      </div>
    </footer>
  );
});
