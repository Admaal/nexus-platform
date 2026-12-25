import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ResponsiveImage } from "./ResponsiveImage";

describe("ResponsiveImage / AC-04, AC-05 y AC-07", () => {
  it("expone WebP responsive, lazy loading y dimensiones reservadas", () => {
    const { container } = render(
      <ResponsiveImage
        src="/images/products/monitor-640.webp"
        srcSet="/images/products/monitor-360.webp 360w, /images/products/monitor-640.webp 640w"
        sizes="33vw"
        fallbackSrc="/images/products/product-fallback.jpg"
        alt="Monitor UltraWide"
        className="product-card__image"
        loading="lazy"
        width={360}
        height={480}
      />,
    );

    const source = container.querySelector("source");
    const img = screen.getByRole("img", { name: "Monitor UltraWide" });
    expect(source).toHaveAttribute("type", "image/webp");
    expect(img).toHaveAttribute("loading", "lazy");
    expect(img).toHaveAttribute("width", "360");
    expect(img).toHaveAttribute("height", "480");
    expect(img).toHaveAttribute("src", "/images/products/product-fallback.jpg");
  });

  it("sin srcSet usa src (no fallbackSrc) y resetea el error cuando cambia src", () => {
    const { rerender } = render(
      <ResponsiveImage
        src="/images/a.webp"
        fallbackSrc="/images/fallback.jpg"
        alt="Foto"
      />,
    );
    const img = screen.getByRole("img", { name: "Foto" });
    expect(img).toHaveAttribute("src", "/images/a.webp");

    fireEvent.error(img);
    expect(screen.getByRole("img", { name: "Foto" })).toHaveAttribute("src", "/images/fallback.jpg");

    rerender(
      <ResponsiveImage
        src="/images/b.webp"
        fallbackSrc="/images/fallback.jpg"
        alt="Foto"
      />,
    );
    expect(screen.getByRole("img", { name: "Foto" })).toHaveAttribute("src", "/images/b.webp");
  });
});
