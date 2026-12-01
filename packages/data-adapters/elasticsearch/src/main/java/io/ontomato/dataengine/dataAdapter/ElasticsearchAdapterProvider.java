package io.ontomato.dataengine.dataAdapter;

public class ElasticsearchAdapterProvider extends EsAdapterProvider {

	@Override
	protected EsDialect dialect() {
		return EsDialect.ELASTICSEARCH;
	}
}
