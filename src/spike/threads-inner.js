onmessage = ({ data }) => {
  new Int32Array(data.buffer)[0] = 7;
  postMessage("ok");
};
