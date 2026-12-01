package io.ontomato.dataengine.dataAdapter;

public class OpensearchAdapterProvider extends EsAdapterProvider {

	@Override
	protected EsDialect dialect() {
		return EsDialect.OPENSEARCH;
	}
}
