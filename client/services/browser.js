(function () {
  const current = window.ChatUIServices || {};
  const composition = window.ChatUIServicesComposition || window.ChatUIServicesFallback || {};
  const models = current.models || composition.models || {};
  const jobs = current.jobs || composition.jobs || {};
  const agent = current.agent || composition.agent || {};
  const chat = current.chat || composition.chat || {};
  const images = current.images || composition.images || {};
  const runtime = current.runtime || composition.runtime || {};

  window.ChatUIServices = Object.freeze({
    ...current,
    models: Object.freeze(models),
    jobs: Object.freeze(jobs),
    agent: Object.freeze(agent),
    chat: Object.freeze(chat),
    images: Object.freeze(images),
    runtime: Object.freeze(runtime),
  });
})();
