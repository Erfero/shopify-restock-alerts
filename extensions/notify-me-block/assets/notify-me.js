/*
  <restock-alert>: submits the "Notify me" form to the app proxy and shows the result.
  Progressive enhancement: no framework, no dependency, one small custom element.
*/
if (!customElements.get('restock-alert')) {
  customElements.define(
    'restock-alert',
    class RestockAlert extends HTMLElement {
      connectedCallback() {
        this.form = this.querySelector('form');
        this.message = this.querySelector('.restock-alert__message');
        this.button = this.querySelector('button[type="submit"]');
        this.form.addEventListener('submit', (event) => this.onSubmit(event));
      }

      endpoint() {
        // Respects market / language sub-folders such as /fr/.
        const root = (window.Shopify && window.Shopify.routes && window.Shopify.routes.root) || '/';
        return root + this.dataset.endpoint.replace(/^\/+/, '');
      }

      async onSubmit(event) {
        event.preventDefault();
        const { email, variant_id: variant, website } = this.form.elements;

        if (!email.checkValidity()) {
          this.show(this.dataset.msgInvalid, true);
          email.setAttribute('aria-invalid', 'true');
          email.focus();
          return;
        }
        email.removeAttribute('aria-invalid');
        this.button.disabled = true;

        try {
          const response = await fetch(this.endpoint(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({
              variant_id: variant.value,
              email: email.value,
              website: website.value,
              locale: document.documentElement.lang || undefined,
            }),
          });
          const data = await response.json().catch(() => ({}));

          if (response.ok && data.status === 'available') this.show(this.dataset.msgAvailable);
          else if (response.ok) this.show(this.dataset.msgSuccess);
          else if (response.status === 422) this.show(this.dataset.msgInvalid, true);
          else if (response.status === 429) this.show(this.dataset.msgBusy, true);
          else this.show(this.dataset.msgError, true);
        } catch (error) {
          this.show(this.dataset.msgError, true);
        } finally {
          this.button.disabled = false;
        }
      }

      show(text, isError = false) {
        this.message.textContent = text;
        this.message.classList.toggle('restock-alert__message--error', isError);
      }
    }
  );
}
