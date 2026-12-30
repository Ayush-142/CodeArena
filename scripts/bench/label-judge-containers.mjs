// Preloaded (NODE_OPTIONS=--import) into every benchmarked worker, old and new alike. Labels the
// judge containers it creates, so the benchmark's cleanup can find exactly its own and never has
// to guess by image name. Changes nothing about how they run.
import Docker from 'dockerode';

const createContainer = Docker.prototype.createContainer;
Docker.prototype.createContainer = function (options, ...rest) {
  const Labels = { ...options.Labels, 'codearena.benchmark': 'judge' };
  return createContainer.call(this, { ...options, Labels }, ...rest);
};
