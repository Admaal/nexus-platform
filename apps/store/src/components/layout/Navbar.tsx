import { Link } from "react-router-dom";
import { CartIcon, ChatIcon, PackageIcon } from "../ui/Icon";

interface NavbarProps {
  itemCount: number;
  onCartOpen: () => void;
  onOrdersOpen: () => void;
  /** Abre el asistente; sin él no se muestra el botón. */
  onHelpOpen?: () => void;
}

export function Navbar({ itemCount, onCartOpen, onOrdersOpen, onHelpOpen }: NavbarProps) {
  return (
    <nav className="navbar" aria-label="Principal">
      <div className="container navbar__inner">
        <Link to="/" className="navbar__logo" onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}>Nexus</Link>

        <div className="navbar__end">
          <ul className="navbar__nav">
            <li><a href="/#productos" className="navbar__nav-link">Catálogo</a></li>
            <li><a href="/#features" className="navbar__nav-link">Características</a></li>
            <li><a href="/#reviews" className="navbar__nav-link">Reseñas</a></li>
          </ul>

          <div className="navbar__actions">
            {onHelpOpen && (
              <button type="button" className="navbar__icon-btn navbar__orders-btn" onClick={onHelpOpen}>
                <ChatIcon strokeWidth={1.5} />
                <span className="navbar__orders-label">Ayuda</span>
              </button>
            )}
            <button type="button" className="navbar__icon-btn navbar__orders-btn" onClick={onOrdersOpen}>
              <PackageIcon strokeWidth={1.5} />
              <span className="navbar__orders-label">Pedidos</span>
            </button>
            <button type="button" className="navbar__icon-btn navbar__cart-btn" onClick={onCartOpen} aria-label={itemCount > 0 ? `Carrito, ${itemCount} artículos` : "Carrito"}>
              <CartIcon strokeWidth={1.5} />
              {itemCount > 0 && <span className="cart-badge fig" key={itemCount}>{itemCount}</span>}
            </button>
          </div>
        </div>
      </div>
    </nav>
  );
}
