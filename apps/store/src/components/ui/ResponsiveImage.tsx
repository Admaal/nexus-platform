import { useState } from "react";

interface ResponsiveImageProps {
  src: string;
  srcSet?: string;
  sizes?: string;
  fallbackSrc?: string;
  alt: string;
  className?: string;
  loading?: "lazy" | "eager";
  fetchPriority?: "high" | "low" | "auto";
  decoding?: "async" | "sync" | "auto";
  width?: number;
  height?: number;
}

export function ResponsiveImage({
  src,
  srcSet,
  sizes,
  fallbackSrc,
  alt,
  className,
  loading,
  fetchPriority,
  decoding = "async",
  width,
  height,
}: ResponsiveImageProps) {
  const imageKey = `${src}|${srcSet ?? ""}`;
  const [failedKey, setFailedKey] = useState<string | null>(null);
  const hasError = failedKey === imageKey;
  const handleError = () => {
    if (!hasError && fallbackSrc) setFailedKey(imageKey);
  };

  if (hasError || !srcSet) {
    const imgSrc = hasError ? (fallbackSrc || src) : src;
    return (
      <img
        src={imgSrc}
        alt={alt}
        className={className}
        loading={loading}
        fetchPriority={fetchPriority}
        decoding={decoding}
        width={width}
        height={height}
        onError={handleError}
      />
    );
  }

  return (
    <picture className="responsive-image">
      <source type="image/webp" srcSet={srcSet} sizes={sizes} />
      <img
        src={fallbackSrc || src}
        alt={alt}
        className={className}
        loading={loading}
        fetchPriority={fetchPriority}
        decoding={decoding}
        width={width}
        height={height}
        onError={handleError}
      />
    </picture>
  );
}
