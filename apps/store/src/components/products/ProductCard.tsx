import { ResponsiveImage } from "../ui/ResponsiveImage";
import { getProductImageSources } from "../../lib/constants";
import type { Product } from "../../types";

interface ProductCardProps {
  product: Product;
  onAddToCart: (product: Product) => void;
}

export function ProductCard({ product, onAddToCart }: ProductCardProps) {
  const image = getProductImageSources(product.name);

  return (
    <article className="product-card">
      <div className="product-card__image-wrap">
        <ResponsiveImage
          {...image}
          alt={product.name}
          className="product-card__image"
          loading="lazy"
          decoding="async"
          width={360}
          height={480}
        />
      </div>
      <div className="product-card__body">
        <div className="product-card__heading">
          <h3 className="product-card__name">{product.name}</h3>
          <span className="product-card__price">{product.price}€</span>
        </div>
        <p className="product-card__desc">{product.description}</p>
        <button
          type="button"
          className="btn btn--card product-card__add-btn"
          aria-label={`Añadir ${product.name} al carrito`}
          onClick={() => onAddToCart(product)}
        >
          Añadir
        </button>
      </div>
    </article>
  );
}
