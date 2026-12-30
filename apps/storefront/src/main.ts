import "./storefront.css";
import { CartStore, bindCartButtons, bindCartPage, bindProductGallery, bindStickyProductBar } from "./cart";
import { bindCheckoutForm } from "./checkout";
import { bindNewsletterForms } from "./newsletter";

declare global {
  interface Window {
    CartBase?: { cart: CartStore };
  }
}

const cart = new CartStore();
window.CartBase = { cart };

bindCartButtons(cart);
bindCartPage(cart);
bindProductGallery();
bindStickyProductBar();
bindNewsletterForms();
bindCheckoutForm();
