// A small client-side shop. Pages render after a delay, like a real app that
// fetches its data, so widgets are tested against content that arrives late.
const products = {
  vase: { name: "Ribbed vase", price: "$38" },
  planter: { name: "Terracotta planter", price: "$24" },
  bowl: { name: "Speckled bowl", price: "$19" },
};
const app = document.querySelector("#app");
let latest = 0;

function view(path) {
  if (path === "/") {
    const items = Object.entries(products).map(
      ([id, p]) => `<li><a href="/products/${id}"><i></i><b>${p.name}</b><span>${p.price}</span></a></li>`,
    );
    return `<h1>Shop</h1><ul>${items.join("")}</ul>`;
  }
  if (path === "/checkout") return `<h1>Checkout</h1><label>Card number <input /></label>`;
  const product = products[path.replace("/products/", "")];
  if (!product) return `<h1>Page not found</h1>`;
  return `<article><i></i><div><h1>${product.name}</h1><p class="price">${product.price}</p>
    <button>Add to cart</button></div></article>`;
}

function render() {
  const turn = ++latest;
  setTimeout(() => {
    if (turn === latest) app.innerHTML = view(location.pathname);
  }, 50);
}

document.addEventListener("click", (event) => {
  const link = event.target.closest("a");
  if (!link || event.metaKey || event.ctrlKey || link.origin !== location.origin) return;
  event.preventDefault();
  history.pushState(null, "", link.href);
  render();
});
addEventListener("popstate", render);
render();
