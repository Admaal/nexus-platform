import { useCallback, useEffect } from "react";
import { useLocation } from "react-router-dom";
import { Footer } from "../components/layout/Footer";
import { HeroSection } from "../components/sections/HeroSection";
import { FeaturesSection } from "../components/sections/FeaturesSection";
import { ReviewsSection } from "../components/sections/ReviewsSection";
import { ProductGrid } from "../components/products/ProductGrid";
import { useProducts } from "../hooks/useProducts";
import type { Cart } from "../hooks/useCart";

function scrollBehavior(): ScrollBehavior {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

export function StorePage({ cart }: { cart: Cart }) {
  const { products, loading, error, reload } = useProducts();
  const { syncWithCatalog } = cart;
  const { hash, key } = useLocation();

  useEffect(() => {
    if (products.length > 0) syncWithCatalog(products);
  }, [products, syncWithCatalog]);

  useEffect(() => {
    if (!hash) return;
    const id = hash.slice(1);
    document.getElementById(id)?.scrollIntoView({ behavior: scrollBehavior() });
  }, [hash, key]);

  const scrollToProducts = useCallback(() => {
    document.getElementById("productos")?.scrollIntoView({ behavior: scrollBehavior() });
  }, []);

  return (
    <>
      <main>
        <HeroSection onShopClick={scrollToProducts} />

        <section className="section catalog" id="productos" aria-labelledby="catalog-title">
          <div className="container">
            <h2 className="section__title" id="catalog-title">Productos destacados</h2>
            <ProductGrid products={products} loading={loading} error={error} onRetry={reload} onAddToCart={cart.addItem} />
          </div>
        </section>

        <div id="reviews">
          <ReviewsSection />
        </div>

        <div id="features">
          <FeaturesSection />
        </div>
      </main>

      <Footer />
    </>
  );
}
