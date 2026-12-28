import { useRef } from "react";
import { useNavigate } from "react-router-dom";
import { useDrawerFocus, useEscapeToClose } from "../../hooks/useDrawer";
import { CartItem } from "./CartItem";
import { Button } from "../ui/Button";
import { ArrowRightIcon, CartIcon } from "../ui/Icon";
import type { CartItem as CartItemData } from "../../types";

interface CartDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  items: CartItemData[];
  total: number;
  onRemove: (id: string) => void;
  onUpdateQuantity: (id: string, quantity: number) => void;
  notice?: string | null;
}

export function CartDrawer({ isOpen, onClose, items, total, onRemove, onUpdateQuantity, notice }: CartDrawerProps) {
  const navigate = useNavigate();
  const drawerRef = useRef<HTMLElement>(null);
  useEscapeToClose(isOpen, onClose);
  useDrawerFocus(isOpen, drawerRef);

  const handleCheckout = () => {
    onClose();
    navigate("/checkout");
  };

  return (
    <>
      {isOpen && <div className="overlay" aria-hidden="true" onClick={onClose} />}
      <aside
        ref={drawerRef}
        tabIndex={-1}
        className={`drawer drawer--right ${isOpen ? "drawer--open" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label="Tu carrito"
        inert={!isOpen}
      >
        <div className="drawer__header">
          <h2 className="drawer__title">Tu Carrito</h2>
          <button type="button" className="drawer__close" onClick={onClose} aria-label="Cerrar">×</button>
        </div>

        <div className="drawer__body">
          {notice && <p className="cart-notice" role="status">{notice}</p>}
          {items.length === 0 ? (
            <div className="drawer__empty">
              <CartIcon className="drawer__empty-icon" />
              <p>Tu carrito está vacío</p>
              <Button variant="ghost" onClick={onClose}>Seguir comprando</Button>
            </div>
          ) : (
            <div className="cart-items">
              {items.map((item) => (
                <CartItem
                  key={item.id}
                  item={item}
                  onRemove={onRemove}
                  onUpdateQuantity={onUpdateQuantity}
                />
              ))}
            </div>
          )}
        </div>

        {items.length > 0 && (
          <div className="drawer__footer">
            <div className="cart-total">
              <span>Total</span>
              <span className="cart-total__amount">{total.toFixed(2)}€</span>
            </div>
            <Button variant="primary" onClick={handleCheckout} className="btn--full">
              Proceder al pago <ArrowRightIcon className="icon--inline" />
            </Button>
          </div>
        )}
      </aside>
    </>
  );
}
