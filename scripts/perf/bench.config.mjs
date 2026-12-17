export default {
  test:{ include:['scripts/perf/hotpaths.measure.jsx'], environment:'happy-dom', testTimeout:240000, fileParallelism:false }
}
