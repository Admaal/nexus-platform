import { useState, type FormEvent } from "react";

export function NewsletterSection() {
  const [email, setEmail] = useState("");
  const [submitted, setSubmitted] = useState(false);

  const handleSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (email.includes("@")) setSubmitted(true);
  };

  return (
    <div className="newsletter">
      <h2 className="newsletter__title" id="newsletter-title">Sé el primero en saber</h2>
      {submitted ? (
        <p className="newsletter__note" role="status">
          La newsletter aún no está conectada: tu correo no se ha guardado.
        </p>
      ) : (
        <form className="newsletter__form" onSubmit={handleSubmit} aria-labelledby="newsletter-title" data-endpoint="">
          <label className="visually-hidden" htmlFor="newsletter-email">Correo electrónico</label>
          <input
            id="newsletter-email"
            type="email"
            className="form-input newsletter__input"
            placeholder="tu@email.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
          <button type="submit" className="btn btn--card newsletter__btn">
            Suscribirme
          </button>
        </form>
      )}
    </div>
  );
}
