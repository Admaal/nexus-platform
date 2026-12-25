import { MAX_LINE_QUANTITY } from "@nexus/domain";
import { ResponsiveImage } from "../ui/ResponsiveImage";
import { getProductImageSources } from "../../lib/constants";
import type { CartItem as CartItemData } from "../../types";

interface CartItemProps {
  item: CartItemData;
  onRemove: (id: string) => void;
  onUpdateQuantity: (id: string, quantity: number) => void;
}

export function CartItem({ item, onRemove, onUpdateQuantity }: CartItemProps) {
  const image = getProductImageSources(item.name);

  return (
    <div className="cart-item">
      <ResponsiveImage
        {...image}
        alt={item.name}
        className="cart-item__image"
        sizes="64px"
        decoding="async"
        width={64}
        height={80}
      />
      <div className="cart-item__info">
        <p className="cart-item__name">{item.name}</p>
        <p className="cart-item__price">{(item.price * item.quantity).toFixed(2)}€</p>
        <div className="cart-item__qty">
          <button
            type="button"
            className="qty-btn"
            disabled={item.quantity <= 1}
            onClick={() => onUpdateQuantity(item.id, item.quantity - 1)}
            aria-label={`Disminuir cantidad de ${item.name}`}
          >
            −
          </button>
          <span className="qty-value">{item.quantity}</span>
          <button
            type="button"
            className="qty-btn"
            disabled={item.quantity >= MAX_LINE_QUANTITY}
            onClick={() => onUpdateQuantity(item.id, item.quantity + 1)}
            aria-label={`Aumentar cantidad de ${item.name}`}
          >
            +
          </button>
        </div>
      </div>
      <button type="button" className="cart-item__remove" onClick={() => onRemove(item.id)} aria-label={`Eliminar ${item.name}`}>
        ×
      </button>
    </div>
  );
}
