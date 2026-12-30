interface ShippingRateOption {
  id: string;
  name: string;
  priceCents: number;
  formattedPrice: string;
}

interface CheckoutSummaryResponse {
  ok: boolean;
  shippingAvailable?: boolean;
  selectedShippingRateId?: string | null;
  shippingRates?: ShippingRateOption[];
  itemCount?: number;
  summary?: {
    currency: string;
    subtotalCents: number;
    discountCents: number;
    shippingCents: number | null;
    taxCents: number;
    taxName: string | null;
    taxIncluded: boolean;
    taxLabel: string;
    taxValue: string;
    totalCents: number | null;
    formatted: {
      subtotal: string;
      discount: string;
      shipping: string | null;
      tax: string;
      total: string | null;
    };
  };
}

const UNSUPPORTED_MESSAGE = "We don't ship to this country yet. Please choose another country.";
const UPDATING_MESSAGE = "Updating shipping and taxes…";
const FAILED_MESSAGE = "We couldn't update shipping and taxes. Your previous totals are shown.";

/**
 * Progressive enhancement for the server-rendered checkout form: when the
 * country, state or shipping method changes, refresh the shipping options
 * and order summary from /api/checkout/summary. Amounts are calculated by
 * the server; this script only renders the returned text. Without JS the
 * form behaves as before (server-rendered values, validated on submit).
 */
export function bindCheckoutForm(): void {
  const form = document.querySelector<HTMLFormElement>("[data-checkout-form]");
  if (!form) return;
  const country = form.querySelector('select[name="country"]') as HTMLSelectElement | null;
  const state = form.querySelector('input[name="state"]') as HTMLInputElement | null;
  const optionsBox = form.querySelector("[data-shipping-options]") as HTMLElement | null;
  const status = form.querySelector("[data-checkout-status]") as HTMLElement | null;
  const submit = form.querySelector("[data-checkout-submit]") as HTMLButtonElement | null;
  if (!country || !optionsBox || !submit) return;

  const radioClass = optionsBox.dataset.shippingRadioClass ?? "";
  const rawItemCount = form.dataset.checkoutItemCount?.trim() ?? "";
  const initialItemCount = /^\d+$/.test(rawItemCount) ? Number(rawItemCount) : Number.NaN;
  let sequence = 0;
  let controller: AbortController | null = null;
  let stateTimer: number | undefined;
  // Disable submit via JS when the initial country has no shipping options,
  // while leaving the server-rendered button enabled for no-JS visitors so
  // they can still switch to a supported country and submit.
  let lastAvailable = optionsBox.querySelector('input[name="shippingRateId"]') !== null;
  submit.disabled = !lastAvailable;

  function selectedRateId(): string {
    return (form!.querySelector('input[name="shippingRateId"]:checked') as HTMLInputElement | null)?.value ?? "";
  }

  function setStatus(message: string): void {
    if (!status) return;
    status.textContent = message;
    status.hidden = message === "";
  }

  function summaryValue(name: string): HTMLElement | null {
    return form!.querySelector(`[data-summary-${name}]`) as HTMLElement | null;
  }

  function setSummaryRow(name: string, label: string | null, value: string, visible: boolean): void {
    const valueEl = summaryValue(name);
    if (!valueEl) return;
    valueEl.textContent = value;
    const row = valueEl.closest("[data-summary-row]") as HTMLElement | null;
    if (row) {
      row.hidden = !visible;
      if (label !== null) {
        const labelEl = row.querySelector("[data-summary-label]") as HTMLElement | null;
        if (labelEl) labelEl.textContent = label;
      }
    }
  }

  function renderOptions(rates: ShippingRateOption[], selectedId: string | null, restoreFocus: boolean): void {
    const nodes: Node[] = [];
    for (const rate of rates) {
      const label = document.createElement("label");
      if (radioClass) label.className = radioClass;
      const input = document.createElement("input");
      input.type = "radio";
      input.name = "shippingRateId";
      input.value = rate.id;
      input.required = true;
      input.checked = rate.id === selectedId;
      const text = document.createElement("span");
      const name = document.createElement("strong");
      name.textContent = rate.name;
      const price = document.createElement("span");
      price.textContent = rate.formattedPrice;
      text.appendChild(name);
      text.appendChild(price);
      label.appendChild(input);
      label.appendChild(text);
      nodes.push(label);
    }
    if (rates.length === 0) {
      const message = document.createElement("p");
      message.textContent = UNSUPPORTED_MESSAGE;
      nodes.push(message);
    }
    optionsBox!.replaceChildren(...nodes);
    if (restoreFocus) {
      (optionsBox!.querySelector('input[name="shippingRateId"]:checked') as HTMLInputElement | null)?.focus();
    }
  }

  function applySummary(data: CheckoutSummaryResponse, restoreFocus: boolean): void {
    const summary = data.summary!;
    renderOptions(data.shippingRates ?? [], data.selectedShippingRateId ?? null, restoreFocus);
    setSummaryRow("subtotal", null, summary.formatted.subtotal, true);
    setSummaryRow("discount", null, `−${summary.formatted.discount}`, summary.discountCents > 0);
    setSummaryRow("shipping", null, summary.formatted.shipping ?? "—", true);
    setSummaryRow(
      "tax",
      summary.taxLabel,
      summary.taxValue,
      summary.taxIncluded || summary.taxCents > 0,
    );
    setSummaryRow("total", null, summary.formatted.total ?? "—", true);
    lastAvailable = Boolean(data.shippingAvailable);
    submit!.disabled = !lastAvailable;
    setStatus("");
  }

  async function refresh(restoreFocus: boolean): Promise<void> {
    const current = ++sequence;
    controller?.abort();
    controller = new AbortController();
    submit!.disabled = true;
    optionsBox!.setAttribute("aria-busy", "true");
    setStatus(UPDATING_MESSAGE);
    const params = new URLSearchParams({
      country: country!.value,
      state: state?.value ?? "",
      shippingRateId: selectedRateId(),
    });
    try {
      const response = await fetch(`/api/checkout/summary?${params.toString()}`, {
        headers: { Accept: "application/json" },
        credentials: "same-origin",
        signal: controller.signal,
      });
      const data = (await response.json()) as CheckoutSummaryResponse;
      if (current !== sequence) return;
      if (!response.ok || !data.ok || !data.summary) throw new Error("summary_failed");
      // The cart changed in another tab: the rendered lines no longer match
      // the totals, so reload rather than show a mismatched summary.
      if (Number.isFinite(initialItemCount) && data.itemCount !== initialItemCount) {
        window.location.reload();
        return;
      }
      applySummary(data, restoreFocus);
    } catch (error) {
      if (current !== sequence || (error instanceof DOMException && error.name === "AbortError")) return;
      // Keep the last correct options and totals; submitting still
      // re-validates shipping and tax on the server.
      submit!.disabled = !lastAvailable;
      setStatus(FAILED_MESSAGE);
    } finally {
      if (current === sequence) optionsBox!.removeAttribute("aria-busy");
    }
  }

  country.addEventListener("change", () => void refresh(false));
  state?.addEventListener("input", () => {
    window.clearTimeout(stateTimer);
    stateTimer = window.setTimeout(() => void refresh(false), 300);
  });
  // Radio inputs are re-rendered on refresh, so listen on the container.
  optionsBox.addEventListener("change", (event) => {
    if ((event.target as HTMLElement).matches('input[name="shippingRateId"]')) {
      void refresh(true);
    }
  });
}
