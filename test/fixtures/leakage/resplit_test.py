from sklearn.model_selection import train_test_split

X_train, X_test = train_test_split(X, test_size=0.2, random_state=0)
X_tr, X_val = train_test_split(X_test, test_size=0.5, random_state=0)