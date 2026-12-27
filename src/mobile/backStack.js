import { useEffect, useRef } from "react";
import { IS_MOBILE } from "../platform";
import { actionRunning } from "../once";

const stack = [];
let root = null;

export function handleBack() {
  if (actionRunning()) return true;
  const top = stack[stack.length - 1];
  if (top) {
    top.current();
    return true;
  }
  return root ? root() : false;
}

function useBackLayer(active, onBack) {
  const ref = useRef(onBack);
  ref.current = onBack;
  useEffect(() => {
    if (!active) return;
    stack.push(ref);
    return () => {
      const i = stack.lastIndexOf(ref);
      if (i >= 0) stack.splice(i, 1);
    };
  }, [active]);
}

function useRootLayer(onBack) {
  const ref = useRef(onBack);
  ref.current = onBack;
  useEffect(() => {
    root = () => ref.current();
    return () => { root = null; };
  }, []);
}

export const useMobileBack = IS_MOBILE ? useBackLayer : () => {};
export const useMobileRootBack = IS_MOBILE ? useRootLayer : () => {};
