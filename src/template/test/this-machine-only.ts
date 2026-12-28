import { guardLoopbackOnlyFetch } from "jive-abstract-connector";

/** Every test's `fetch` reaches this machine alone, so a test that forgets its fake fails instead of calling a live API. */
guardLoopbackOnlyFetch();
