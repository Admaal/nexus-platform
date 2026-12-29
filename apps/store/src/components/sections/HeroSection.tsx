import { memo } from "react";
import { ResponsiveImage } from "../ui/ResponsiveImage";

const HERO_IMAGE = {
  src: "/images/hero/hero-1024.webp",
  srcSet:
    "/images/hero/hero-640.webp 640w, /images/hero/hero-1024.webp 1024w, /images/hero/hero-1600.webp 1600w",
  sizes: "100vw",
  fallbackSrc: "/images/hero/hero-fallback.jpg",
};

export const HeroSection = memo(function HeroSection({ onShopClick }: { onShopClick: () => void }) {
  return (
    <section className="hero" aria-labelledby="hero-title">
      <ResponsiveImage
        {...HERO_IMAGE}
        alt="Escritorio minimalista con equipamiento Nexus"
        className="hero__image"
        loading="eager"
        fetchPriority="high"
        decoding="async"
        width={1600}
        height={900}
      />
      <div className="container hero__frame">
        <div className="hero__sheet stock">
          <h1 className="hero__title" id="hero-title">Diseñado para crear.</h1>
          <p className="hero__subtitle lead">
            Equipamiento para profesionales que valoran la calidad, el diseño y el rendimiento.
          </p>
          <button type="button" className="btn btn--ink btn--lg hero__cta" onClick={onShopClick}>
            Explorar la colección
          </button>
        </div>
      </div>
    </section>
  );
});
