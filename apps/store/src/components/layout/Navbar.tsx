import { Link } from "react-router-dom";
import { CartIcon, PackageIcon } from "../ui/Icon";

interface NavbarProps {
  itemCount: number;
  onCartOpen: () => void;
  onOrdersOpen: () => void;
}

function scrollBehavior(): ScrollBehavior {
  return typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ? "auto"
    : "smooth";
}

export function Navbar({ itemCount, onCartOpen, onOrdersOpen }: NavbarProps) {
  return (
    <nav className="navbar" aria-label="Principal">
      <div className="container navbar__inner">
        <Link to="/" className="navbar__logo" onClick={() => window.scrollTo({ top: 0, behavior: scrollBehavior() })}>Nexus</Link>

        <div className="navbar__end">
          <ul className="navbar__nav">
            <li><Link to="/#productos" className="navbar__nav-link">Catálogo</Link></li>
            <li><Link to="/#features" className="navbar__nav-link">Características</Link></li>
            <li><Link to="/#reviews" className="navbar__nav-link">Reseñas</Link></li>
          </ul>

          <div className="navbar__actions">
            <button type="button" className="navbar__icon-btn navbar__orders-btn" onClick={onOrdersOpen} aria-label="Pedidos">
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
