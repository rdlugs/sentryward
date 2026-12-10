import { app } from "./app.ts";
import { env } from "./config/env.ts";
import { loadCatalog } from "./review/library/catalog.ts";

// Pack files ship with the code, so a broken one stops the API at startup
// rather than failing the library page later.
loadCatalog();

app.listen(env.PORT, () => {
  console.log(`Sentryward API listening on port ${env.PORT}`);
});
