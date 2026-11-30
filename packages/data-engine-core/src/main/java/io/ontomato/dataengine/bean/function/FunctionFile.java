package io.ontomato.dataengine.bean.function;

import lombok.AllArgsConstructor;
import lombok.Data;
import lombok.NoArgsConstructor;

/** One source file inside a unified executable Function file bundle. */
@Data
@NoArgsConstructor
@AllArgsConstructor
public class FunctionFile {
  private String path;
  private String content;
}
