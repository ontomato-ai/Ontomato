package io.ontomato.dataengine.service;

import io.ontomato.dataengine.bean.function.Function;

/** The Function contract owned by Actions: OPERATION_WRITE plus a valid file bundle. */
public final class ActionFunctionAdmission {
  private ActionFunctionAdmission() {}

  public static void requireSupported(Function function, LangService messages, String lang) {
    if (!Function.OPERATION_WRITE.equals(function.getOperation()))
      throw new IllegalArgumentException("Function.operation=" + function.getOperation() + ": "
          + messages.get(lang, "Action.unsupportedFunction"));
    function.setFiles(FunctionPackage.accept(function.getFiles(), function.getParameters(), lang));
  }
}
