import { memo } from "react";
import { StarIcon } from "../ui/Icon";

const REVIEWS = [
  {
    text: "La calidad del teclado mecánico es increíble. Llevo tres meses usándolo a diario y la experiencia de escritura es superior a cualquier otro que haya probado.",
    author: "Carlos M.",
    role: "Desarrollador Senior",
    stars: 5,
  },
  {
    text: "El proceso de compra fue impecable. Hice el pedido y en menos de un minuto tenía la factura en mi correo. El envío llegó al día siguiente.",
    author: "Laura G.",
    role: "Diseñadora UX",
    stars: 5,
  },
  {
    text: "Buscaba un monitor para trabajo en diseño y este supera mis expectativas. Los colores son precisos y el contraste es perfecto para sesiones largas.",
    author: "Miguel R.",
    role: "Director Creativo",
    stars: 5,
  },
];

function Stars({ count }: { count: number }) {
  return (
    <div className="review-card__stars" role="img" aria-label={`${count} de 5 estrellas`}>
      {Array.from({ length: count }, (_, index) => (
        <StarIcon key={index} className="review-card__star" />
      ))}
    </div>
  );
}

export const ReviewsSection = memo(function ReviewsSection() {
  return (
    <section className="section reviews" aria-labelledby="reviews-title">
      <div className="container">
        <h2 className="section__title" id="reviews-title">Lo que dicen nuestros clientes</h2>
        <ul className="reviews__cards">
          {REVIEWS.map((r) => (
            <li key={r.author} className="review-card stock">
              <Stars count={r.stars} />
              <blockquote className="review-card__text">
                <p>{r.text}</p>
              </blockquote>
              <p className="review-card__author">
                {r.author}
                <span className="review-card__role">{r.role}</span>
              </p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
});
